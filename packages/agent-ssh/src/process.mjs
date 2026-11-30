import { spawn } from 'node:child_process';
import { askpassEnv, sshArgs } from './ssh.mjs';

// Runs one ssh process in its own session (like `setsid -w`), so ssh has no controlling
// terminal and uses SSH_ASKPASS. On timeout the whole process group is stopped.
export async function runSsh(options, remoteCommand, { stdin = 'ignore', stdout = 'inherit', stderr = 'inherit', timeoutMs, env = process.env } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be positive.');
  const auth = await askpassEnv(options, env);
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(options.ssh, sshArgs(options, remoteCommand), {
        detached: true, env: auth.env,
        stdio: [typeof stdin === 'string' ? stdin : 'pipe', typeof stdout === 'string' ? stdout : 'pipe', typeof stderr === 'string' ? stderr : 'pipe'],
      });
      let timedOut = false, killer;
      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
        killer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }, 2000);
      }, timeoutMs);
      if (typeof stdin !== 'string') {
        stdin.on('error', (error) => { child.stdin.destroy(); reject(error); });
        child.stdin.on('error', () => { /* the exit code reports the failure */ });
        stdin.pipe(child.stdin);
      }
      if (typeof stdout !== 'string') child.stdout.pipe(stdout);
      if (typeof stderr !== 'string') child.stderr.pipe(stderr);
      child.on('error', (error) => { clearTimeout(timer); clearTimeout(killer); reject(error.code === 'ENOENT' ? new Error(`ssh client not found: ${options.ssh}`) : error); });
      child.on('close', (code, signal) => { clearTimeout(timer); clearTimeout(killer); resolve({ code, signal, timedOut }); });
    });
  } finally { await auth.cleanup(); }
}
