import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { formatMessage, notify, resolveNotifier } from '../src/notify.mjs';
import { runAndNotify, watch } from '../src/run.mjs';

const fakeYobiru = fileURLToPath(new URL('../fixtures/fake-yobiru', import.meta.url));
const cli = fileURLToPath(new URL('../bin/callback-kit.mjs', import.meta.url));
const execute = promisify(execFile);
const quiet = () => new Writable({ write(_chunk, _encoding, done) { done(); } });

function recorder() {
  const sent = [];
  return { sent, notifier: { type: 'stdout' }, log: (line) => sent.push(JSON.parse(line)) };
}

async function webhook(t, status = 200) {
  const received = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => { received.push({ headers: request.headers, body: JSON.parse(body) }); response.statusCode = status; response.end(); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}/hook`, received };
}

test('transport selection rejects ambiguous or unsafe settings', () => {
  assert.throws(() => resolveNotifier({}, {}), /No transport/);
  assert.throws(() => resolveNotifier({}, { CALLBACK_WEBHOOK_URL: 'https://x', CALLBACK_YOBIRU_DEST: 'mac/grok' }), /one transport/);
  assert.throws(() => resolveNotifier({ webhook: 'https://user:pw@x' }, {}), /token/);
  assert.throws(() => resolveNotifier({ dest: '--evil' }, {}), /invalid/);
  assert.deepEqual(resolveNotifier({}, { CALLBACK_YOBIRU_DEST: 'mac/grok' }), { type: 'yobiru', dest: 'mac/grok', bin: 'yobiru' });
  assert.throws(() => formatMessage('urgent', 'x'), /kind/);
  assert.match(formatMessage('done', 'x'.repeat(9000)).message, /\[truncated\]$/);
});

test('yobiru transport runs the launcher with sh, an optional home, and wakes immediately', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'callback-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const log = path.join(directory, 'yobiru.log');
  process.env.FAKE_YOBIRU_LOG = log;
  t.after(() => { delete process.env.FAKE_YOBIRU_LOG; delete process.env.FAKE_YOBIRU_FAIL; });
  // The fixture is not executable, like a launcher whose executable bit was lost on unpacking.
  const notifier = resolveNotifier({}, { CALLBACK_YOBIRU_DEST: 'mac/grok', CALLBACK_YOBIRU_BIN: fakeYobiru, CALLBACK_YOBIRU_HOME: '/workspace/yobiru-data' });
  await notify(notifier, 'done', 'build finished');
  const args = (await fs.readFile(log, 'utf8')).split('--end--\n')[0].trim().split('\n');
  assert.deepEqual(args, ['--home', '/workspace/yobiru-data', 'send', 'mac/grok', '[done] build finished', '--kind', 'notice', '--wake', 'now']);
  process.env.FAKE_YOBIRU_FAIL = '1';
  await assert.rejects(notify(notifier, 'notice', 'x'), /yobiru send failed: yobiru: error: peer not allowed/);
  await assert.rejects(notify(resolveNotifier({ dest: 'mac/grok', yobiru: 'yobiru-not-installed' }, {}), 'notice', 'x'), /CALLBACK_YOBIRU_BIN/);
});

test('webhook transport posts JSON with a bearer token and reports HTTP errors', async (t) => {
  const hook = await webhook(t);
  const notifier = resolveNotifier({}, { CALLBACK_WEBHOOK_URL: hook.url, CALLBACK_WEBHOOK_TOKEN: 'tok' });
  await notify(notifier, 'stuck', 'worker idle');
  assert.equal(hook.received[0].headers.authorization, 'Bearer tok');
  assert.equal(hook.received[0].body.kind, 'stuck');
  assert.equal(hook.received[0].body.message, '[stuck] worker idle');
  assert.equal(hook.received[0].body.source, os.hostname());
  await notify(resolveNotifier({}, { CALLBACK_WEBHOOK_URL: hook.url, CALLBACK_SOURCE: 'mac-coordinator' }), 'notice', 'renamed');
  assert.equal(hook.received[1].body.source, 'mac-coordinator');
  assert.throws(() => resolveNotifier({}, { CALLBACK_WEBHOOK_URL: hook.url, CALLBACK_SOURCE: ' ' }), /CALLBACK_SOURCE/);
  const failing = await webhook(t, 500);
  await assert.rejects(notify({ type: 'webhook', url: failing.url }, 'notice', 'x'), /HTTP 500/);
});

test('run reports done or failed with the exit code and output tail', async () => {
  const r = recorder();
  assert.equal(await runAndNotify(r.notifier, 'echo building; echo ok', { label: 'build', stdout: quiet(), stderr: quiet(), log: r.log }), 0);
  assert.equal(await runAndNotify(r.notifier, 'echo boom >&2; exit 4', { label: 'deploy', stdout: quiet(), stderr: quiet(), log: r.log }), 4);
  assert.match(r.sent[0].message, /^\[done\] build: exit 0 after \d+s\n---\nbuilding\nok$/);
  assert.match(r.sent[1].message, /^\[failed\] deploy: exit 4 .*\n---\nboom$/s);
});

test('watch notifies once on a stuck pattern, once when stale, and finishes on until', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'callback-watch-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const status = path.join(directory, 'status.txt');
  const script = ['working', 'Error 429 Too Many Requests', 'Error 429 Too Many Requests', 'working 2', 'working 2', 'working 2', 'all tasks complete'];
  let clock = 0, poll = 0;
  await fs.writeFile(status, script[0]);
  const r = recorder();
  const result = await watch(r.notifier, { check: `cat '${status}'`, label: 'orca', stuck: /429/, until: /complete/,
    staleMs: 2 * 60000, now: () => clock, log: r.log,
    sleep: async () => { clock += 60000; await fs.writeFile(status, script[++poll]); } });
  assert.deepEqual(result, { result: 'done', polls: 7 });
  assert.deepEqual(r.sent.map((item) => item.message.split('\n')[0]),
    ['[stuck] orca: output matches /429/', '[stuck] orca: no change for 2 min', '[done] orca: finished']);
});

test('CLI dry-run prints the payload and validates input', async () => {
  const { stdout } = await execute(process.execPath, [cli, 'notify', '--dry-run', '--kind', 'done', 'all', 'good']);
  assert.equal(JSON.parse(stdout).message, '[done] all good');
  await assert.rejects(execute(process.execPath, [cli, 'notify', '--dry-run', '--kind', 'bad', 'x']), /--kind must be/);
  await assert.rejects(execute(process.execPath, [cli, 'run', '--dry-run', '--', 'exit 3']), (error) => error.code === 3 && /\[failed\]/.test(error.stdout));
});
