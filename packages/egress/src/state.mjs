import { execFile, spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { portOpen } from './tunnel.mjs';

const execute = promisify(execFile);

export function stateDirectory(env = process.env) {
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'agent-machome');
}

export function statePaths(directory, socks) {
  return { file: path.join(directory, `egress-${socks.port}.json`), log: path.join(directory, `egress-${socks.port}.log`) };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// A PID alone does not prove identity; require that the process is an `egress up`.
export async function isSupervisor(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || !alive(pid)) return false;
  let command;
  try { command = (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').join(' '); }
  catch {
    try { command = (await execute('ps', ['-p', String(pid), '-o', 'command='])).stdout; }
    catch { return false; }
  }
  return /egress(\.mjs)?\s+up\b/.test(command);
}

export async function readState(paths) {
  try { return JSON.parse(await fs.readFile(paths.file, 'utf8')); } catch { return null; }
}

export async function claimState(paths, record) {
  await fs.mkdir(path.dirname(paths.file), { recursive: true, mode: 0o700 });
  const existing = await readState(paths);
  if (existing && existing.pid !== record.pid && await isSupervisor(existing.pid)) {
    throw new Error(`An egress supervisor (pid ${existing.pid}) already manages ${record.socks}.`);
  }
  const temporary = `${paths.file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(record) + '\n', { mode: 0o600 });
  await fs.rename(temporary, paths.file);
  return async () => {
    const current = await readState(paths);
    if (current?.pid === record.pid) await fs.rm(paths.file, { force: true });
  };
}

// Starts a detached `egress up` unless one is already running for this SOCKS port.
export async function ensure({ paths, socks, upArgs, bin, health, waitMs = 30000 }) {
  const existing = await readState(paths);
  if (existing && await isSupervisor(existing.pid)) {
    return { status: 'running', pid: existing.pid, ...(await health().catch((error) => ({ unhealthy: error.message }))) };
  }
  if (await portOpen(socks)) throw new Error(`${socks.address} is in use by something that is not an egress supervisor; leaving it alone.`);
  await fs.mkdir(path.dirname(paths.log), { recursive: true, mode: 0o700 });
  const out = openSync(paths.log, 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, [bin, 'up', ...upArgs], { detached: true, stdio: ['ignore', out, out] });
    child.unref();
  } finally { closeSync(out); }
  const deadline = Date.now() + waitMs;
  let last;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (!alive(child.pid)) throw new Error(`egress up exited during startup; see ${paths.log}.`);
    try { return { status: 'started', pid: child.pid, ...(await health()) }; }
    catch (error) { last = error; }
  }
  return { status: 'starting', pid: child.pid, unhealthy: last?.message, log: paths.log };
}

export async function stop(paths, { waitMs = 10000 } = {}) {
  const existing = await readState(paths);
  if (!existing) return { status: 'not-running' };
  if (!await isSupervisor(existing.pid)) {
    await fs.rm(paths.file, { force: true });
    return { status: 'not-running', removedStaleState: true };
  }
  process.kill(existing.pid, 'SIGTERM');
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && alive(existing.pid)) await new Promise((resolve) => setTimeout(resolve, 100));
  if (alive(existing.pid)) throw new Error(`Supervisor ${existing.pid} did not stop within ${waitMs} ms.`);
  return { status: 'stopped', pid: existing.pid };
}
