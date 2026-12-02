#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { chooseRoute, runSsh } from '../src/process.mjs';
import { resolveOptions, withPath } from '../src/ssh.mjs';
import { download, upload } from '../src/transfer.mjs';

const help = `Usage:
  agent-ssh run [options] -- <command>          Run a shell command on the target
  agent-ssh upload [options] <local> <remote>   Copy a file to the target, verified by SHA-256
  agent-ssh download [options] <remote> <local> Copy a file from the target, verified by SHA-256
  agent-ssh check [options]                     Confirm that the target answers

Options:
  --target user@host       Or AGENT_SSH_TARGET
  --jump user@host[,...]   Jump host(s), e.g. reach a company test machine through the Mac
  --fallback-jump user@host[,...]
                           Or AGENT_SSH_FALLBACK_JUMP. Used only when a connection probe of the
                           primary route fails; a command that has started is never re-run
  --connect-timeout SECONDS  SSH handshake timeout (default 30, or AGENT_SSH_CONNECT_TIMEOUT)
  --no-rsync               upload: always stream over ssh stdin instead of resumable rsync
  --password-env NAME      Read the password from environment variable NAME (default: key auth only)
  --identity PATH  --port N  --timeout SECONDS (run: 120, upload: scaled by size, download: 600)
  --no-path                Do not prepend /usr/local/bin, /opt/homebrew/bin and ~/.local/bin

upload uses rsync --partial into <remote>.part when both ends have rsync, so rerunning an
interrupted upload resumes it. upload and download use their own SSH connection
(ControlPath=none, or AGENT_SSH_XFER_CONTROL_PATH), separate from any ControlMaster.
run never forwards stdin, so a remote command cannot swallow input or leave a 0-byte file.
Pass passwords only through the environment; never on the command line.
`;

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    target: { type: 'string' }, jump: { type: 'string' }, 'fallback-jump': { type: 'string' }, 'password-env': { type: 'string' },
    'connect-timeout': { type: 'string' }, 'no-rsync': { type: 'boolean' },
    identity: { type: 'string' }, port: { type: 'string' }, timeout: { type: 'string' },
    'no-path': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  const [action, ...rest] = positionals;
  if (!action || values.help) { console.log(help); return; }
  const number = (value, name) => {
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error(`--${name} must be a positive integer.`);
    return Number(value);
  };
  const resolved = resolveOptions({ target: values.target, jump: values.jump, fallbackJump: values['fallback-jump'],
    passwordEnv: values['password-env'], identity: values.identity, port: number(values.port, 'port'),
    connectTimeout: number(values['connect-timeout'], 'connect-timeout'), rsync: values['no-rsync'] ? false : undefined,
    remotePath: values['no-path'] ? [] : undefined });
  // Probe once up front so every ssh call of this command uses the same route.
  const options = await chooseRoute(resolved);
  if (options.route === 'fallback') console.error(`agent-ssh: primary route did not connect; using fallback jump ${options.jump}.`);
  const timeout = number(values.timeout, 'timeout');
  const timeoutMs = timeout === undefined ? undefined : timeout * 1000;

  if (action === 'run' || action === 'check') {
    const command = action === 'check' ? 'echo agent-ssh-ok' : rest.join(' ');
    if (!command.trim()) throw new Error('run needs a command after --.');
    const result = await runSsh(options, withPath(options, command), { timeoutMs: timeoutMs ?? 120000 });
    if (result.timedOut) { console.error(`agent-ssh: timed out after ${(timeoutMs ?? 120000) / 1000}s.`); process.exitCode = 124; }
    else process.exitCode = result.code ?? 1;
    return;
  }
  if (rest.length !== 2) throw new Error(`${action} needs exactly two paths. Use --help.`);
  if (action === 'upload') console.log(JSON.stringify(await upload(options, rest[0], rest[1], { timeoutMs })));
  else if (action === 'download') console.log(JSON.stringify(await download(options, rest[0], rest[1], { timeoutMs })));
  else throw new Error(`Unknown command: ${action}. Use --help.`);
}

main().catch((error) => {
  console.error(`agent-ssh: ${error.message}`);
  process.exitCode = 1;
});
