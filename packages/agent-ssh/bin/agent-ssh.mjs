#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { runSsh } from '../src/process.mjs';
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
  --password-env NAME      Read the password from environment variable NAME (default: key auth only)
  --identity PATH  --port N  --timeout SECONDS (run: 120, upload: scaled by size, download: 600)
  --no-path                Do not prepend /usr/local/bin, /opt/homebrew/bin and ~/.local/bin

run never forwards stdin, so a remote command cannot swallow input or leave a 0-byte file.
Pass passwords only through the environment; never on the command line.
`;

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    target: { type: 'string' }, jump: { type: 'string' }, 'password-env': { type: 'string' },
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
  const options = resolveOptions({ target: values.target, jump: values.jump, passwordEnv: values['password-env'],
    identity: values.identity, port: number(values.port, 'port'), remotePath: values['no-path'] ? [] : undefined });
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
