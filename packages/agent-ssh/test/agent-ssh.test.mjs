import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Writable } from 'node:stream';
import { quote, resolveOptions, sshArgs, withPath } from '../src/ssh.mjs';
import { runSsh } from '../src/process.mjs';
import { download, transferTimeoutMs, upload } from '../src/transfer.mjs';

const fakeSsh = fileURLToPath(new URL('../fixtures/fake-ssh.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../bin/agent-ssh.mjs', import.meta.url));
const execute = promisify(execFile);

async function workspace(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-ssh-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const log = path.join(directory, 'ssh.log');
  const env = { ...process.env, FAKE_SSH_LOG: log };
  const options = resolveOptions({ target: 'me@mac.example.ts.net', ssh: fakeSsh }, env);
  const calls = async () => (await fs.readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { directory, env, options, calls };
}

function sink() {
  const chunks = [];
  const stream = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
  stream.text = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

test('quote survives quotes, spaces and shell metacharacters', async () => {
  const value = `it's "$HOME" ; rm -rf / \`x\``;
  const { stdout } = await execute('sh', ['-c', `printf %s ${quote(value)}`]);
  assert.equal(stdout, value);
});

test('options reject passwords passed as values and unsafe hosts', () => {
  assert.throws(() => resolveOptions({ target: '-oProxyCommand=x' }, {}), /user@host/);
  assert.throws(() => resolveOptions({ target: 'h', passwordEnv: 'hunter2!' }, {}), /NAME of an environment variable/);
  assert.throws(() => resolveOptions({ target: 'h', passwordEnv: 'MAC_SSH_PASSWORD' }, {}), /empty or unset/);
  assert.throws(() => resolveOptions({}, {}), /AGENT_SSH_TARGET/);
  assert.equal(resolveOptions({}, { AGENT_SSH_TARGET: 'me@mac' }).target, 'me@mac');
});

test('ssh arguments use BatchMode for keys, put the target after --, and add jump hosts', () => {
  const keys = sshArgs(resolveOptions({ target: 'me@mac', jump: 'me@mac', identity: '/k', port: 2222 }, {}), 'ls');
  assert.deepEqual(keys.slice(-3), ['--', 'me@mac', 'ls']);
  assert.ok(keys.includes('BatchMode=yes'));
  assert.deepEqual(keys.slice(keys.indexOf('-J'), keys.indexOf('-J') + 2), ['-J', 'me@mac']);
  const password = sshArgs(resolveOptions({ target: 'me@mac', passwordEnv: 'PW' }, { PW: 'x' }), 'ls');
  assert.ok(!password.includes('BatchMode=yes') && password.includes('NumberOfPasswordPrompts=1'));
  assert.equal(withPath(resolveOptions({ target: 'h' }, {}), 'brew -v'), 'export PATH=/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH; brew -v');
});

test('the askpass helper holds no secret, is private, and is removed afterwards', async (t) => {
  const w = await workspace(t);
  const env = { ...w.env, MAC_SSH_PASSWORD: 's3cr3t pass', FAKE_SSH_EXPECT: 's3cr3t pass' };
  const options = resolveOptions({ target: 'me@mac', ssh: fakeSsh, passwordEnv: 'MAC_SSH_PASSWORD' }, env);
  const result = await runSsh(options, 'true', { env, stdout: 'ignore', timeoutMs: 10000 });
  assert.equal(result.code, 0);
  const [call] = await w.calls();
  assert.equal(call.password, 's3cr3t pass');
  assert.equal(call.askpassMode, 0o700);
  assert.ok(!call.askpassText.includes('s3cr3t'));
  assert.ok(!call.args.some((arg) => arg.includes('s3cr3t')));
  const leftovers = (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith('agent-ssh-') && !name.startsWith('agent-ssh-test-'));
  assert.deepEqual(leftovers, []);
});

test('run does not forward stdin and returns the remote exit code', async (t) => {
  const w = await workspace(t);
  const out = sink();
  const result = await runSsh(w.options, 'cat; echo done; exit 3', { stdout: out, env: w.env, timeoutMs: 10000 });
  assert.equal(result.code, 3);
  assert.equal(out.text(), 'done\n');
});

test('run stops the whole process group on timeout', async (t) => {
  const w = await workspace(t);
  const started = Date.now();
  const result = await runSsh(w.options, 'sleep 30', { stdout: 'ignore', env: w.env, timeoutMs: 300 });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 5000);
});

test('upload streams a large binary file, verifies it, and leaves no partial file', async (t) => {
  const w = await workspace(t);
  const local = path.join(w.directory, 'big.bin');
  const remote = path.join(w.directory, "remote dir's", 'big copy.bin');
  await fs.mkdir(path.dirname(remote));
  await fs.writeFile(local, randomBytes(3 * 1024 * 1024 + 17));
  const result = await upload(w.options, local, remote);
  assert.equal(result.bytes, 3 * 1024 * 1024 + 17);
  assert.deepEqual(await fs.readFile(remote), await fs.readFile(local));
  assert.deepEqual((await fs.readdir(path.dirname(remote))).filter((name) => name.endsWith('.partial')), []);
});

test('upload reports a remote failure instead of claiming success', async (t) => {
  const w = await workspace(t);
  const local = path.join(w.directory, 'a.txt');
  await fs.writeFile(local, 'hello');
  await assert.rejects(upload(w.options, local, path.join(w.directory, 'missing-dir', 'a.txt')), /Upload exited with/);
});

test('download writes atomically and verifies the checksum', async (t) => {
  const w = await workspace(t);
  const remote = path.join(w.directory, 'src.bin');
  const local = path.join(w.directory, 'dst.bin');
  await fs.writeFile(remote, randomBytes(512 * 1024));
  const result = await download(w.options, remote, local);
  assert.equal(result.bytes, 512 * 1024);
  assert.deepEqual(await fs.readFile(local), await fs.readFile(remote));
  await assert.rejects(download(w.options, path.join(w.directory, 'nope'), path.join(w.directory, 'x')), /Download exited/);
  assert.deepEqual((await fs.readdir(w.directory)).filter((name) => name.includes('.partial')), []);
});

test('transfer timeout grows with file size', () => {
  assert.equal(transferTimeoutMs(0), 120000);
  assert.equal(transferTimeoutMs(100 * 1024 * 1024), 120000 + 400000);
});

test('the CLI runs commands and propagates exit codes', async (t) => {
  const w = await workspace(t);
  const env = { ...w.env, AGENT_SSH_BIN: fakeSsh, AGENT_SSH_TARGET: 'me@mac' };
  const { stdout } = await execute(process.execPath, [cli, 'check'], { env });
  assert.equal(stdout, 'agent-ssh-ok\n');
  await assert.rejects(execute(process.execPath, [cli, 'run', '--', 'exit 7'], { env }), (error) => error.code === 7);
  await assert.rejects(execute(process.execPath, [cli, 'run', '--timeout', '1', '--', 'sleep 20'], { env }), (error) => error.code === 124);
});
