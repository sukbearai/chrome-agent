import { spawn } from 'node:child_process';
import { askpassEnv, sshArgs } from './ssh.mjs';

// Runs one process in its own session (like `setsid -w`), so ssh has no controlling
// terminal and uses SSH_ASKPASS. On timeout the whole process group is stopped.
export function runProcess(file, args, { stdin = 'ignore', stdout = 'inherit', stderr = 'inherit', timeoutMs, env = process.env, notFound } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be positive.');
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      detached: true, env,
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
    child.on('error', (error) => {
      clearTimeout(timer); clearTimeout(killer);
      reject(error.code === 'ENOENT' ? new Error(notFound ?? `${file} not found.`) : error);
    });
    child.on('close', (code, signal) => { clearTimeout(timer); clearTimeout(killer); resolve({ code, signal, timedOut }); });
  });
}

// Runs one ssh command. When options.fallbackJump is set, the route is chosen first by a
// connection probe (see chooseRoute); the command itself always runs exactly once.
export async function runSsh(options, remoteCommand, { channel, env = process.env, ...io } = {}) {
  if (!Number.isFinite(io.timeoutMs) || io.timeoutMs <= 0) throw new Error('timeoutMs must be positive.');
  if (options.fallbackJump) options = await chooseRoute(options, { env });
  const auth = await askpassEnv(options, env);
  try {
    return await runProcess(options.ssh, sshArgs(options, remoteCommand, { channel }), { ...io, env: auth.env, notFound: `ssh client not found: ${options.ssh}` });
  } finally { await auth.cleanup(); }
}

// Picks the primary route (options.jump, or direct) unless a connection probe proves it cannot
// connect; only then is fallbackJump used. The probe runs `true`, which has no side effects, so
// this is the only thing ever retried. A real command is never re-run on another route, even if
// it exits with 255, because it may already have written something before the link dropped.
// Returns a copy with jump set to the chosen route, fallbackJump cleared and route set to
// 'primary' or 'fallback', so later calls with it do not probe again.
export async function chooseRoute(options, { env = process.env } = {}) {
  if (!options.fallbackJump) return { ...options, route: options.route ?? 'primary' };
  const primary = { ...options, fallbackJump: undefined };
  const quiet = { stdout: 'ignore', stderr: 'ignore', env };
  // An existing ControlMaster for the primary route answers instantly without a new handshake.
  const auth = await askpassEnv(primary, env);
  try {
    const master = await runProcess(primary.ssh, ['-O', 'check', ...sshArgs(primary, 'true').slice(0, -1)],
      { ...quiet, env: auth.env, timeoutMs: 10000, notFound: `ssh client not found: ${primary.ssh}` });
    if (master.code === 0) return { ...primary, route: 'primary' };
  } finally { await auth.cleanup(); }
  const probe = await runSsh(primary, 'true', { ...quiet, timeoutMs: (primary.connectTimeout + 15) * 1000 });
  // 255 is ssh's own failure (connect, auth, jump); a timeout means the handshake hung. Anything
  // else means the shell ran, so the primary route connects.
  if (!probe.timedOut && probe.code !== 255) return { ...primary, route: 'primary' };
  return { ...primary, jump: options.fallbackJump, route: 'fallback', primaryJump: options.jump };
}
