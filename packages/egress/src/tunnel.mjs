import { spawn } from 'node:child_process';
import net from 'node:net';
import { checkEgress } from './socks.mjs';

export function tunnelArgs(options, socks) {
  if (options.passwordEnv) throw new Error('The tunnel runs unattended and needs SSH key authentication; --password-env is not supported.');
  const args = ['-N', '-D', `${socks.host === '::1' ? '[::1]' : socks.host}:${socks.port}`,
    '-o', 'ExitOnForwardFailure=yes', '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${options.connectTimeout}`,
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];
  if (options.port) args.push('-p', String(options.port));
  if (options.identity) args.push('-i', options.identity, '-o', 'IdentitiesOnly=yes');
  if (options.jump) args.push('-J', options.jump);
  args.push('--', options.target);
  return args;
}

export function portOpen(socks, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: socks.host, port: socks.port });
    const done = (value) => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const pause = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

// Keeps one `ssh -D` running. Restarts it when ssh exits or when the egress check fails
// `maxFailures` times in a row, with exponential backoff that resets after a healthy period.
export async function supervise(options, socks, {
  check = {}, checkEveryMs = 60000, maxFailures = 3, startupMs = 20000,
  backoffMs = 1000, maxBackoffMs = 60000, signal, log = () => {},
  spawnSsh = (args) => spawn(options.ssh, args, { stdio: ['ignore', 'ignore', 'inherit'] }),
} = {}) {
  if (await portOpen(socks)) throw new Error(`${socks.address} is already in use; refusing to start a second tunnel.`);
  let delay = backoffMs;
  let starts = 0;
  while (!signal?.aborted) {
    starts++;
    const child = spawnSsh(tunnelArgs(options, socks));
    let exited = false;
    const exit = new Promise((resolve) => {
      child.once('exit', (code, sig) => { exited = true; resolve({ code, signal: sig }); });
      child.once('error', (error) => { exited = true; resolve({ error }); });
    });
    const stop = () => { if (!exited) child.kill('SIGTERM'); };
    signal?.addEventListener('abort', stop, { once: true });
    const startedAt = Date.now();
    log({ event: 'start', attempt: starts, via: options.target, socks: socks.address });

    let ready = false;
    while (!exited && !signal?.aborted && Date.now() - startedAt < startupMs) {
      if (await portOpen(socks, 500)) { ready = true; break; }
      await pause(200, signal);
    }
    if (ready) {
      let failures = 0, announced = false;
      while (!exited && !signal?.aborted) {
        try {
          const { ip } = await checkEgress(socks, check);
          // Log the first success after each start or recovery, not every check.
          if (failures || !announced) log({ event: 'healthy', ip });
          announced = true;
          failures = 0;
        } catch (error) {
          failures++;
          log({ event: 'check-failed', failures, error: error.message });
          if (failures >= maxFailures) { log({ event: 'restart', reason: 'egress check failed' }); stop(); break; }
        }
        await Promise.race([pause(checkEveryMs, signal), exit]);
      }
    } else if (!exited && !signal?.aborted) {
      log({ event: 'restart', reason: `SOCKS port not ready within ${startupMs} ms` });
      stop();
    }
    const result = await exit;
    signal?.removeEventListener('abort', stop);
    if (signal?.aborted) break;
    log({ event: 'exit', ...(result.error ? { error: result.error.message } : { code: result.code, signal: result.signal }) });
    if (Date.now() - startedAt > maxBackoffMs) delay = backoffMs;
    await pause(delay, signal);
    delay = Math.min(delay * 2, maxBackoffMs);
  }
  log({ event: 'stopped' });
  return { starts };
}
