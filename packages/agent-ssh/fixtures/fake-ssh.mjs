#!/usr/bin/env node
// Stands in for ssh in tests: parses arguments like ssh, records them, and runs the remote
// command locally with sh. FAKE_SSH_DOWN lists routes that cannot connect ("direct" for no -J,
// otherwise a -J value); FAKE_SSH_MASTER=up makes `-O check` report a running ControlMaster.
// FAKE_SSH_NO_RSYNC=1 answers the rsync preflight as if the remote had none. FAKE_SSH_DROP=N
// simulates a link that dies mid-upload: the remote `cat >` gets N bytes, then the remote shell
// is killed and ssh exits 255. FAKE_SSH_CORRUPT=1 flips the last byte of an upload in transit.
// FAKE_SSH_ALLOW lets commands containing that text through even on a FAKE_SSH_DOWN route.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
const withValue = new Set('BbcDEeFIiJLlmOoPpQRSWw'.split(''));
const flags = {};
let index = 0;
for (; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--') { index += 1; break; }
  if (!arg.startsWith('-') || arg.length < 2) break;
  const letter = arg[1];
  if (withValue.has(letter)) {
    const value = arg.length > 2 ? arg.slice(2) : args[++index];
    (flags[letter] ??= []).push(value);
  }
}
const target = args[index];
const command = args.slice(index + 1).join(' ');
const jump = flags.J?.at(-1) ?? null;
const control = flags.O?.at(-1) ?? null;
let password = null;
if (process.env.SSH_ASKPASS) {
  password = spawnSync(process.env.SSH_ASKPASS, { encoding: 'utf8' }).stdout.trim();
  if (process.env.FAKE_SSH_EXPECT && password !== process.env.FAKE_SSH_EXPECT) { console.error('Permission denied'); process.exit(255); }
}
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ args, target, command, jump, control, user: flags.l?.at(-1) ?? null, password,
  askpassMode: process.env.SSH_ASKPASS ? (fs.statSync(process.env.SSH_ASKPASS).mode & 0o777) : null,
  askpassText: process.env.SSH_ASKPASS ? fs.readFileSync(process.env.SSH_ASKPASS, 'utf8') : null }) + '\n');
if (control === 'check') {
  if (process.env.FAKE_SSH_MASTER === 'up') { console.error('Master running'); process.exit(0); }
  console.error('Control socket connect: No such file or directory'); process.exit(255);
}
const down = (process.env.FAKE_SSH_DOWN ?? '').split(',').filter(Boolean);
const allowed = process.env.FAKE_SSH_ALLOW && command.includes(process.env.FAKE_SSH_ALLOW);
if (down.includes(jump ?? 'direct') && !allowed) { console.error('ssh: connect to host: Connection timed out'); process.exit(255); }
if (process.env.FAKE_SSH_NO_RSYNC && command.includes('command -v rsync')) { console.log('agent-ssh-rsync-no'); process.exit(0); }
if (process.env.FAKE_SSH_DROP && command.includes('cat >')) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const shell = spawn('sh', ['-c', command], { stdio: ['pipe', 'inherit', 'inherit'] });
  shell.stdin.write(Buffer.concat(chunks).subarray(0, Number(process.env.FAKE_SSH_DROP)));
  setTimeout(() => { shell.kill('SIGKILL'); console.error('Connection reset by peer'); process.exit(255); }, 300);
} else if (process.env.FAKE_SSH_CORRUPT && command.includes('cat >')) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = Buffer.concat(chunks);
  if (input.length) input[input.length - 1] ^= 0xff;
  const result = spawnSync('sh', ['-c', command], { input, stdio: ['pipe', 'inherit', 'inherit'] });
  process.exit(result.status ?? 1);
} else {
  const result = spawnSync('sh', ['-c', command], { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
