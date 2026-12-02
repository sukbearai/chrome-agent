import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Writable } from 'node:stream';
import { quote, resolveOptions, sshArgs, sshOptionArgs, withPath } from '../src/ssh.mjs';
import { chooseRoute, runSsh } from '../src/process.mjs';
import { acquireUploadLock, lockFile } from '../src/lock.mjs';
import { download, transferTimeoutMs, upload } from '../src/transfer.mjs';

const fakeSsh = fileURLToPath(new URL('../fixtures/fake-ssh.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../bin/agent-ssh.mjs', import.meta.url));
const execute = promisify(execFile);

async function workspace(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-ssh-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const log = path.join(directory, 'ssh.log');
  const env = { ...process.env, FAKE_SSH_LOG: log, AGENT_SSH_LOCK_DIR: directory };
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
  await assert.rejects(upload(w.options, local, path.join(w.directory, 'missing-dir', 'a.txt'), { env: w.env }), /Upload( \(rsync\))? exited with/);
  await assert.rejects(upload({ ...w.options, rsync: false }, local, path.join(w.directory, 'missing-dir', 'a.txt'), { env: w.env }), /Upload exited with/);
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

const hasRsync = spawnSync('rsync', ['--version']).status === 0;
const stream = (options) => ({ ...options, rsync: false });
const remoteFiles = async (directory) => (await fs.readdir(directory)).filter((name) => /\.(partial|part)$/.test(name));

async function uploadCase(t, size = 256 * 1024) {
  const w = await workspace(t);
  const local = path.join(w.directory, 'new.bin');
  const remote = path.join(w.directory, 'target.bin');
  await fs.writeFile(local, randomBytes(size));
  await fs.writeFile(remote, 'original contents');
  return { ...w, local, remote };
}

test('connectTimeout defaults to 30 s and reads AGENT_SSH_CONNECT_TIMEOUT', () => {
  assert.equal(resolveOptions({ target: 'h' }, {}).connectTimeout, 30);
  assert.equal(resolveOptions({ target: 'h' }, { AGENT_SSH_CONNECT_TIMEOUT: '90' }).connectTimeout, 90);
  assert.equal(resolveOptions({ target: 'h', connectTimeout: 5 }, { AGENT_SSH_CONNECT_TIMEOUT: '90' }).connectTimeout, 5);
  assert.throws(() => resolveOptions({ target: 'h' }, { AGENT_SSH_CONNECT_TIMEOUT: '10s' }), /AGENT_SSH_CONNECT_TIMEOUT/);
  assert.ok(sshArgs(resolveOptions({ target: 'h' }, {}), 'ls').includes('ConnectTimeout=30'));
});

test('transfers get their own ControlPath; interactive commands keep the user config', () => {
  const options = resolveOptions({ target: 'h' }, {});
  const interactive = sshArgs(options, 'ls');
  assert.ok(!interactive.some((arg) => arg.startsWith('Control')));
  const transfer = sshArgs(options, 'ls', { channel: 'transfer' });
  assert.ok(transfer.includes('ControlPath=none') && transfer.includes('ControlMaster=no'));
  assert.deepEqual(transfer.slice(-3), ['--', 'h', 'ls']);
  const own = sshOptionArgs(resolveOptions({ target: 'h' }, { AGENT_SSH_XFER_CONTROL_PATH: '/tmp/agent-ssh-xfer-%r@%h:%p' }), { channel: 'transfer' });
  assert.ok(own.includes('ControlPath=/tmp/agent-ssh-xfer-%r@%h:%p') && own.includes('ControlMaster=auto') && own.includes('ControlPersist=no'));
});

test('upload and download calls all use the transfer ControlPath', async (t) => {
  const w = await uploadCase(t);
  await upload(w.options, w.local, w.remote, { env: w.env });
  await download(w.options, w.remote, path.join(w.directory, 'back.bin'), { env: w.env });
  const calls = await w.calls();
  assert.ok(calls.length >= 3);
  for (const call of calls) assert.ok(call.args.includes('ControlPath=none'), JSON.stringify(call.args));
  await runSsh(w.options, 'true', { stdout: 'ignore', env: w.env, timeoutMs: 10000 });
  assert.ok(!(await w.calls()).at(-1).args.includes('ControlPath=none'));
});

test('stream upload verifies the temporary file before replacing the target', async (t) => {
  const w = await uploadCase(t);
  const result = await upload(stream(w.options), w.local, w.remote, { env: w.env });
  assert.equal(result.method, 'stream');
  assert.deepEqual(await fs.readFile(w.remote), await fs.readFile(w.local));
  assert.equal((await fs.stat(w.remote)).mode & 0o777, 0o600);
  const [call] = await w.calls();
  assert.ok(call.command.indexOf('sha256sum') < call.command.indexOf('mv -f'), 'checksum runs before the rename');
  assert.deepEqual(await remoteFiles(w.directory), []);
});

test('a stream cut off mid-upload leaves the target untouched and removes the temporary file', async (t) => {
  const w = await uploadCase(t);
  const env = { ...w.env, FAKE_SSH_DROP: '1000' };
  await assert.rejects(upload(stream(w.options), w.local, w.remote, { env }), /Upload exited with 255/);
  assert.equal(await fs.readFile(w.remote, 'utf8'), 'original contents');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(await remoteFiles(w.directory), []);
  assert.match((await w.calls()).at(-1).command, /^rm -f .*\.partial'$/);
});

test('a checksum mismatch never replaces the target', async (t) => {
  const w = await uploadCase(t);
  const env = { ...w.env, FAKE_SSH_CORRUPT: '1' };
  await assert.rejects(upload(stream(w.options), w.local, w.remote, { env }), /checksum mismatch.*was not replaced/);
  assert.equal(await fs.readFile(w.remote, 'utf8'), 'original contents');
  assert.deepEqual(await remoteFiles(w.directory), []);
});

test('rsync upload resumes from <remote>.part and replaces the target only after verification', { skip: !hasRsync && 'rsync not installed' }, async (t) => {
  const w = await uploadCase(t, 2 * 1024 * 1024 + 5);
  const data = await fs.readFile(w.local);
  // A previous upload broke off halfway; its part must be completed, not appended to or ignored.
  await fs.writeFile(`${w.remote}.part`, data.subarray(0, 1024 * 1024));
  const result = await upload(w.options, w.local, w.remote, { env: w.env });
  assert.equal(result.method, 'rsync');
  assert.deepEqual(await fs.readFile(w.remote), data);
  assert.equal((await fs.stat(w.remote)).mode & 0o777, 0o600);
  assert.deepEqual(await remoteFiles(w.directory), []);
  const calls = await w.calls();
  const transfer = calls.find((call) => call.command.includes('rsync --server'));
  assert.ok(transfer.args.includes('ControlPath=none'));
  // GNU rsync passes `-l me host`, macOS rsync passes `me@host`; either way the user arrives.
  assert.ok(transfer.user === 'me' || transfer.target === 'me@mac.example.ts.net', JSON.stringify(transfer));
  assert.ok(!calls.some((call) => call.command.includes('cat >')), 'rsync replaces the stream, never appends');
});

test('rsync fixes a stale part that matches size and mtime', { skip: !hasRsync && 'rsync not installed' }, async (t) => {
  const w = await uploadCase(t);
  const part = `${w.remote}.part`;
  await fs.writeFile(part, randomBytes(256 * 1024));
  const { mtime } = await fs.stat(w.local);
  await fs.utimes(part, mtime, mtime);
  await upload(w.options, w.local, w.remote, { env: w.env });
  assert.deepEqual(await fs.readFile(w.remote), await fs.readFile(w.local));
});

test('a failed rsync keeps the part for resume and leaves the target untouched', { skip: !hasRsync && 'rsync not installed' }, async (t) => {
  const w = await uploadCase(t);
  await assert.rejects(upload(w.options, w.local, w.remote, { env: { ...w.env, FAKE_SSH_DOWN: 'direct', FAKE_SSH_ALLOW: 'command -v rsync' } }),
    /Upload \(rsync\) exited.*run the same upload again to resume/s);
  assert.equal(await fs.readFile(w.remote, 'utf8'), 'original contents');
});

test('upload falls back to the ssh stream when either end lacks rsync', async (t) => {
  const w = await uploadCase(t);
  const local = await upload({ ...w.options, rsync: path.join(w.directory, 'no-rsync') }, w.local, w.remote, { env: w.env });
  assert.deepEqual([local.method, local.fallbackReason], ['stream', 'no local rsync']);
  if (hasRsync) {
    const remote = await upload(w.options, w.local, w.remote, { env: { ...w.env, FAKE_SSH_NO_RSYNC: '1' } });
    assert.deepEqual([remote.method, remote.fallbackReason], ['stream', 'no remote rsync']);
  }
  const quoted = path.join(w.directory, "it's here.bin");
  const odd = await upload(w.options, w.local, quoted, { env: w.env });
  assert.deepEqual([odd.method, odd.fallbackReason], ['stream', 'remote path needs quoting']);
  assert.deepEqual(await fs.readFile(quoted), await fs.readFile(w.local));
});

test('only one upload to the same target and path runs at a time', async (t) => {
  const w = await uploadCase(t);
  const lock = await acquireUploadLock(w.options, w.remote, { env: w.env });
  await assert.rejects(acquireUploadLock(w.options, w.remote, { env: w.env }), /Another agent-ssh upload .* is running/);
  await assert.rejects(upload(w.options, w.local, w.remote, { env: w.env }), /Another agent-ssh upload/);
  assert.equal(await fs.readFile(w.remote, 'utf8'), 'original contents');
  const other = await acquireUploadLock(w.options, `${w.remote}.other`, { env: w.env });
  await other.release();
  await lock.release();
  await upload(w.options, w.local, w.remote, { env: w.env });
  assert.deepEqual((await fs.readdir(w.directory)).filter((name) => name.includes('agent-ssh-lock')), []);
});

test('concurrent uploads of the same file: one wins, the other is refused', async (t) => {
  const w = await uploadCase(t, 1024 * 1024);
  const results = await Promise.allSettled([
    upload(stream(w.options), w.local, w.remote, { env: w.env }),
    upload(stream(w.options), w.local, w.remote, { env: w.env }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /Another agent-ssh upload/);
  assert.deepEqual(await fs.readFile(w.remote), await fs.readFile(w.local));
});

test('a lock left by a dead process is taken over', async (t) => {
  const w = await uploadCase(t);
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  await fs.writeFile(lockFile(w.options, w.remote, { env: w.env }), `${dead.stdout}\n`);
  const result = await upload(w.options, w.local, w.remote, { env: w.env });
  assert.equal(result.bytes, 256 * 1024);
});

test('fallbackJump is used only when the primary route fails the connection probe', async (t) => {
  const w = await workspace(t);
  const options = resolveOptions({ target: 'me@mac', ssh: fakeSsh, fallbackJump: 'me@backup' }, w.env);
  assert.equal(resolveOptions({ target: 'h' }, { AGENT_SSH_FALLBACK_JUMP: 'me@backup' }).fallbackJump, 'me@backup');
  assert.throws(() => resolveOptions({ target: 'h', fallbackJump: '-oProxyCommand=x' }, {}), /fallback-jump/);

  const up = await chooseRoute(options, { env: w.env });
  assert.deepEqual([up.route, up.jump, up.fallbackJump], ['primary', undefined, undefined]);
  let calls = await w.calls();
  assert.deepEqual(calls.map((c) => c.control ?? c.command), ['check', 'true']);

  const master = await chooseRoute(options, { env: { ...w.env, FAKE_SSH_MASTER: 'up', FAKE_SSH_DOWN: 'direct' } });
  assert.equal(master.route, 'primary');

  const down = await chooseRoute(options, { env: { ...w.env, FAKE_SSH_DOWN: 'direct' } });
  assert.deepEqual([down.route, down.jump], ['fallback', 'me@backup']);

  // runSsh probes, then runs the command once over the fallback.
  await fs.rm(path.join(w.directory, 'ssh.log'));
  const out = sink();
  const result = await runSsh(options, 'echo hi', { stdout: out, env: { ...w.env, FAKE_SSH_DOWN: 'direct' }, timeoutMs: 10000 });
  assert.equal(result.code, 0);
  assert.equal(out.text(), 'hi\n');
  calls = await w.calls();
  assert.deepEqual(calls.map((c) => [c.control ?? c.command, c.jump]), [['check', null], ['true', null], ['echo hi', 'me@backup']]);
});

test('a command that has started is never retried, even when it exits 255', async (t) => {
  const w = await workspace(t);
  const options = resolveOptions({ target: 'me@mac', ssh: fakeSsh, fallbackJump: 'me@backup' }, w.env);
  const counter = path.join(w.directory, 'runs.txt');
  const result = await runSsh(options, `echo run >> ${quote(counter)}; exit 255`, { stdout: 'ignore', env: w.env, timeoutMs: 10000 });
  assert.equal(result.code, 255);
  assert.equal(await fs.readFile(counter, 'utf8'), 'run\n');
  const calls = await w.calls();
  assert.equal(calls.filter((c) => c.command.includes('runs.txt')).length, 1);
  assert.ok(calls.every((c) => c.jump === null), 'a 255 from the command does not switch to the fallback');
});

test('uploads and downloads take the fallback route when the primary does not connect', async (t) => {
  const w = await uploadCase(t);
  const env = { ...w.env, FAKE_SSH_DOWN: 'direct' };
  const options = { ...w.options, fallbackJump: 'me@backup' };
  const up = await upload(options, w.local, w.remote, { env });
  assert.equal(up.route, 'fallback');
  const down = await download(options, w.remote, path.join(w.directory, 'back.bin'), { env });
  assert.equal(down.route, 'fallback');
  const probes = (await w.calls()).filter((c) => c.command === 'true');
  assert.equal(probes.length, 2, 'one probe per transfer, not per ssh call');
});

test('the CLI accepts --fallback-jump, --connect-timeout and --no-rsync', async (t) => {
  const w = await uploadCase(t);
  const env = { ...w.env, AGENT_SSH_BIN: fakeSsh, AGENT_SSH_TARGET: 'me@mac' };
  const { stdout, stderr } = await execute(process.execPath, [cli, 'run', '--fallback-jump', 'me@backup', '--connect-timeout', '45', '--', 'echo ok'],
    { env: { ...env, FAKE_SSH_DOWN: 'direct' } });
  assert.equal(stdout, 'ok\n');
  assert.match(stderr, /using fallback jump me@backup/);
  const last = (await w.calls()).at(-1);
  assert.ok(last.args.includes('ConnectTimeout=45'));
  const uploaded = JSON.parse((await execute(process.execPath, [cli, 'upload', '--no-rsync', w.local, w.remote], { env })).stdout);
  assert.equal(uploaded.method, 'stream');
  await assert.rejects(execute(process.execPath, [cli, 'run', '--connect-timeout', '0', '--', 'true'], { env }), /connect-timeout/);
});
