import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export async function command(file, args) {
  return execute(file, args, { timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
}

// Parses `lsof -Fpn` output into [{ pid, address }].
export async function listeners(port, run) {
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

export function isLoopback(address) {
  return /^(127\.0\.0\.1|\[::1\]|localhost):\d+$/.test(address);
}

export async function serveStatus(run) {
  return JSON.parse((await run('tailscale', ['serve', 'status', '--json'])).stdout || '{}');
}

export async function tailscaleStatus(run) {
  return JSON.parse((await run('tailscale', ['status', '--json'])).stdout);
}

export function requireMac(platform) {
  if (platform !== 'darwin') throw new Error('mac-host manages launchd and Tailscale Serve on macOS only.');
}
