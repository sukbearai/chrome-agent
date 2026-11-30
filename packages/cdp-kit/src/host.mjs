import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { discover } from './connect.mjs';
import { acquireLock, prepareProfile, supportDirectory } from './profile.mjs';
import { isOwnRoute, requireFreeRoute, routesAtPort } from './serve.mjs';

const execute = promisify(execFile);
const chromeExecutable = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export function validateHostOptions(options) {
  const result = { cdpPort: 9224, tailnetPort: 9223,
    profile: path.join(supportDirectory, 'chrome'), url: 'about:blank', ...options };
  for (const key of ['cdpPort', 'tailnetPort']) {
    if (!Number.isInteger(result[key]) || result[key] < 1024 || result[key] > 65535) {
      throw new Error(`${key} must be an integer between 1024 and 65535.`);
    }
  }
  if (result.cdpPort === result.tailnetPort) throw new Error('CDP and tailnet ports must differ.');
  if (typeof result.profile !== 'string' || !result.profile.trim() || result.profile.includes('\0')) throw new Error('Invalid profile path.');
  result.profile = path.resolve(result.profile);
  if (result.profile === path.parse(result.profile).root) throw new Error('Profile cannot be the filesystem root.');
  let url;
  try { url = new URL(result.url); } catch { throw new Error('URL must be an absolute HTTP(S) URL or about:blank.'); }
  if ((url.href !== 'about:blank' && !['http:', 'https:'].includes(url.protocol)) || url.username || url.password) {
    throw new Error('URL must be HTTP(S) without credentials, or about:blank.');
  }
  result.url = url.href;
  return result;
}

async function command(file, args) {
  return execute(file, args, { timeout: 10000, maxBuffer: 2 * 1024 * 1024 });
}

async function listeners(port, run) {
  let stdout;
  try { ({ stdout } = await run('/usr/sbin/lsof', ['-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'])); }
  catch (error) { if (error.code === 1 && !error.stdout?.trim()) return []; throw error; }
  let pid;
  const found = [];
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    if (line.startsWith('n')) found.push({ pid, address: line.slice(1) });
  }
  return found;
}

function interrupted() { const error = new Error('Host interrupted.'); error.name = 'AbortError'; return error; }
function checkAbort(signal) { if (signal?.aborted) throw interrupted(); }

function wake(child, signal, milliseconds) {
  return new Promise((resolve) => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      child?.off('exit', finish); child?.off('error', finish);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    child?.once('exit', finish); child?.once('error', finish);
    signal?.addEventListener('abort', finish, { once: true });
    timer = setTimeout(finish, milliseconds);
    if (signal?.aborted) finish();
  });
}

async function terminate(child, childDone, exited, graceMs) {
  if (exited()) return;
  child.kill('SIGTERM');
  const wait = (milliseconds) => new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    childDone.then(() => { clearTimeout(timer); resolve(); });
  });
  await wait(graceMs);
  if (!exited()) {
    child.kill('SIGKILL');
    await wait(1000);
  }
  if (!exited()) throw new Error('Owned Chrome did not exit; profile lock retained for manual inspection.');
}

export async function runHost(options, dependencies = {}) {
  const config = validateHostOptions(options);
  const { platform = process.platform, signal, run = command,
    spawnBrowser = (args) => spawn(chromeExecutable, args, { stdio: ['ignore', 'ignore', 'inherit'] }),
    ready = (value) => console.log(JSON.stringify(value)), monitorMs = 2000,
    startupMs = 15000, graceMs = 3000, lockRoot = path.join(supportDirectory, 'locks'),
  } = dependencies;
  if (platform !== 'darwin') throw new Error('The host command runs only on macOS. probe and endpoint also work on Linux.');
  checkAbort(signal);
  const serveStatus = async () => JSON.parse((await run('tailscale', ['serve', 'status', '--json'])).stdout);
  requireFreeRoute(await serveStatus(), config.tailnetPort);
  if ((await listeners(config.cdpPort, run)).length) throw new Error(`Local CDP port ${config.cdpPort} is already occupied; no existing browser will be reused.`);
  const status = JSON.parse((await run('tailscale', ['status', '--json'])).stdout);
  const dnsName = status.Self?.DNSName?.replace(/\.$/, '');
  if (status.BackendState !== 'Running' || !dnsName || !/^[a-zA-Z0-9.-]+$/.test(dnsName)) {
    throw new Error('Tailscale must be running with a valid Self.DNSName.');
  }
  let releaseProfile, releasePort, child, childDone, didExit = false, spawnError;
  let route = 'untouched';
  const errors = [];
  try {
    releasePort = await acquireLock(path.join(lockRoot, `serve-${config.tailnetPort}.lock`));
    releaseProfile = await acquireLock(`${config.profile}.cdp-kit-lock`);
    await prepareProfile(config.profile);
    checkAbort(signal);
    requireFreeRoute(await serveStatus(), config.tailnetPort);
    if ((await listeners(config.cdpPort, run)).length) throw new Error(`Local CDP port ${config.cdpPort} became occupied.`);
    checkAbort(signal);
    child = spawnBrowser([
      `--user-data-dir=${config.profile}`, `--remote-debugging-port=${config.cdpPort}`,
      '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check', config.url,
    ]);
    childDone = new Promise((resolve) => {
      child.once('exit', () => { didExit = true; resolve(); });
      child.on('error', (error) => {
        spawnError = error;
        if (!child.pid) { didExit = true; resolve(); }
      });
    });
    const deadline = Date.now() + startupMs;
    while (true) {
      checkAbort(signal);
      if (spawnError || didExit) throw spawnError ?? new Error('Owned Chrome exited before CDP was ready.');
      const bound = await listeners(config.cdpPort, run);
      if (bound.some((item) => item.pid !== child.pid || item.address !== `127.0.0.1:${config.cdpPort}`)) {
        throw new Error('CDP listener is not owned by the spawned Chrome on 127.0.0.1; refusing exposure.');
      }
      if (bound.length) {
        try { await discover(`http://127.0.0.1:${config.cdpPort}`, { timeoutMs: 500 }); break; }
        catch { /* Chrome can bind before its discovery endpoint is ready. */ }
      }
      if (Date.now() >= deadline) throw new Error('Chrome CDP startup timed out.');
      await wake(child, signal, 150);
    }
    checkAbort(signal);
    if (didExit) throw new Error('Owned Chrome exited before Serve setup.');
    requireFreeRoute(await serveStatus(), config.tailnetPort);
    const bound = await listeners(config.cdpPort, run);
    if (!bound.length || bound.some((item) => item.pid !== child.pid || item.address !== `127.0.0.1:${config.cdpPort}`)) {
      throw new Error('CDP listener ownership or loopback binding changed before Serve setup.');
    }
    checkAbort(signal);
    route = 'attempted';
    await run('tailscale', ['serve', '--bg', `--tcp=${config.tailnetPort}`, `tcp://127.0.0.1:${config.cdpPort}`]);
    if (!isOwnRoute(await serveStatus(), config.tailnetPort, config.cdpPort)) throw new Error('Serve setup did not produce the expected dedicated TCP route.');
    route = 'active';
    checkAbort(signal);
    if (didExit) throw new Error('Owned Chrome exited during Serve setup.');
    await ready({ event: 'ready', endpoint: `http://${dnsName}:${config.tailnetPort}`,
      profile: config.profile, chromePid: child.pid, cdpPort: config.cdpPort, tailnetPort: config.tailnetPort });
    while (!didExit && !signal?.aborted) {
      await wake(child, signal, monitorMs);
      if (spawnError) throw spawnError;
      if (didExit || signal?.aborted) break;
      if (!isOwnRoute(await serveStatus(), config.tailnetPort, config.cdpPort)) {
        throw new Error('Serve route changed while running; stopping the owned Chrome and leaving foreign configuration untouched.');
      }
    }
  } catch (error) { errors.push(error); }
  finally {
    if (route !== 'untouched') {
      try {
        const current = await serveStatus();
        if (isOwnRoute(current, config.tailnetPort, config.cdpPort)) {
          await run('tailscale', ['serve', `--tcp=${config.tailnetPort}`, 'off']);
          if (routesAtPort(await serveStatus(), config.tailnetPort).length) throw new Error('Serve cleanup left configuration on the selected port; inspect it manually.');
        } else if (routesAtPort(current, config.tailnetPort).length) {
          throw new Error('Serve route ownership no longer matches; foreign configuration was left untouched.');
        }
      } catch (error) { errors.push(error); }
    }
    if (child) {
      try { await terminate(child, childDone, () => didExit, graceMs); }
      catch (error) { errors.push(error); }
    }
    if (releaseProfile && (!child || didExit)) {
      try { await releaseProfile(); } catch (error) { errors.push(error); }
    }
    if (releasePort) {
      try { await releasePort(); } catch (error) { errors.push(error); }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map((error) => error.message).join('\n'));
}
