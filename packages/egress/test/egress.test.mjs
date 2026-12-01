import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveOptions } from '@agent-machome/agent-ssh';
import { checkEgress, parseSocks } from '../src/socks.mjs';
import { portOpen, supervise, tunnelArgs } from '../src/tunnel.mjs';

const fakeSsh = fileURLToPath(new URL('../fixtures/fake-ssh-socks.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../bin/egress.mjs', import.meta.url));
const execute = promisify(execFile);

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// A plain-text "what is my IP" service; tests can change the answer.
async function ipService(t, state = { ip: '203.0.113.7', chunked: false }) {
  const server = http.createServer((_request, response) => {
    response.setHeader('content-type', 'text/plain');
    if (!state.chunked) response.setHeader('content-length', Buffer.byteLength(state.ip));
    response.end(state.ip);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}/`, state };
}

async function workspace(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'egress-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const log = path.join(directory, 'ssh.log');
  process.env.FAKE_SSH_LOG = log;
  t.after(() => { delete process.env.FAKE_SSH_LOG; });
  const starts = async () => (await fs.readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { directory, starts, socks: parseSocks(`127.0.0.1:${await freePort()}`) };
}

async function until(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return; await new Promise((resolve) => setTimeout(resolve, 50)); }
  throw new Error('Condition not met in time.');
}

test('SOCKS must stay on loopback and the tunnel uses unattended key auth', () => {
  assert.throws(() => parseSocks('0.0.0.0:1080'), /loopback/);
  assert.throws(() => parseSocks('127.0.0.1:80'), /1024/);
  const options = resolveOptions({ target: 'me@vps', identity: '/k' }, {});
  const args = tunnelArgs(options, parseSocks('127.0.0.1:1080'));
  assert.deepEqual(args.slice(0, 3), ['-N', '-D', '127.0.0.1:1080']);
  assert.ok(args.includes('ExitOnForwardFailure=yes') && args.includes('BatchMode=yes'));
  assert.deepEqual(args.slice(-2), ['--', 'me@vps']);
  assert.throws(() => tunnelArgs(resolveOptions({ target: 'me@vps', passwordEnv: 'PW' }, { PW: 'x' }), parseSocks('127.0.0.1:1080')), /key authentication/);
});

test('checkEgress reads the IP through SOCKS and enforces the expected IP', async (t) => {
  const w = await workspace(t);
  const service = await ipService(t);
  const options = resolveOptions({ target: 'me@vps', ssh: fakeSsh }, {});
  const controller = new AbortController();
  const running = supervise(options, w.socks, { check: { checkUrl: service.url }, checkEveryMs: 60000, signal: controller.signal });
  t.after(async () => { controller.abort(); await running; });
  await until(() => portOpen(w.socks));
  assert.deepEqual(await checkEgress(w.socks, { checkUrl: service.url }), { ip: '203.0.113.7' });
  service.state.chunked = true;
  assert.deepEqual(await checkEgress(w.socks, { checkUrl: service.url, expectIp: '203.0.113.7' }), { ip: '203.0.113.7' });
  await assert.rejects(checkEgress(w.socks, { checkUrl: service.url, expectIp: '198.51.100.1' }), /expected 198\.51\.100\.1/);
  service.state.ip = '<html>blocked</html>';
  await assert.rejects(checkEgress(w.socks, { checkUrl: service.url }), /plain IP/);
});

test('the supervisor restarts ssh after it dies and stops cleanly', async (t) => {
  const w = await workspace(t);
  const service = await ipService(t);
  const events = [];
  const controller = new AbortController();
  const running = supervise(resolveOptions({ target: 'me@vps', ssh: fakeSsh }, {}), w.socks, {
    check: { checkUrl: service.url }, checkEveryMs: 100, backoffMs: 50, signal: controller.signal, log: (entry) => events.push(entry) });
  t.after(async () => { controller.abort(); await running; });
  await until(async () => (await w.starts()).length === 1 && events.some((entry) => entry.event === 'healthy'));
  process.kill((await w.starts())[0].pid, 'SIGKILL');
  await until(async () => (await w.starts()).length === 2 && await portOpen(w.socks));
  controller.abort();
  assert.deepEqual(await running, { starts: 2 });
  assert.equal(await portOpen(w.socks), false);
  assert.ok(events.some((entry) => entry.event === 'exit'));
});

test('the supervisor restarts the tunnel when the egress IP is wrong', async (t) => {
  const w = await workspace(t);
  const service = await ipService(t);
  const events = [];
  const controller = new AbortController();
  const running = supervise(resolveOptions({ target: 'me@vps', ssh: fakeSsh }, {}), w.socks, {
    check: { checkUrl: service.url, expectIp: '198.51.100.1' }, checkEveryMs: 50, maxFailures: 2, backoffMs: 50,
    signal: controller.signal, log: (entry) => events.push(entry) });
  t.after(async () => { controller.abort(); await running; });
  await until(async () => (await w.starts()).length >= 2);
  controller.abort();
  await running;
  assert.ok(events.some((entry) => entry.event === 'restart' && entry.reason === 'egress check failed'));
});

test('the supervisor refuses a SOCKS port that is already in use', async (t) => {
  const w = await workspace(t);
  const blocker = net.createServer().listen(w.socks.port, '127.0.0.1');
  t.after(() => blocker.close());
  await until(() => portOpen(w.socks));
  await assert.rejects(supervise(resolveOptions({ target: 'me@vps', ssh: fakeSsh }, {}), w.socks), /already in use/);
});

test('CLI ensure starts one background supervisor, status reports it, stop ends it', async (t) => {
  const w = await workspace(t);
  const service = await ipService(t);
  const env = { ...process.env, AGENT_SSH_BIN: fakeSsh, EGRESS_VIA: 'me@vps', EGRESS_CHECK_URL: service.url, FAKE_SSH_LOG: path.join(w.directory, 'ssh.log') };
  const run = (...args) => execute(process.execPath, [cli, ...args, '--socks', w.socks.address, '--state-dir', w.directory], { env });
  t.after(() => run('stop').catch(() => {}));
  const first = JSON.parse((await run('ensure', '--expect-ip', '203.0.113.7')).stdout);
  assert.equal(first.status, 'started');
  assert.equal(first.ip, '203.0.113.7');
  const second = JSON.parse((await run('ensure')).stdout);
  assert.deepEqual([second.status, second.pid], ['running', first.pid]);
  const status = JSON.parse((await run('status')).stdout);
  assert.deepEqual([status.running, status.pid, status.via, status.ip], [true, first.pid, 'me@vps', '203.0.113.7']);
  assert.equal(JSON.parse((await run('check')).stdout).ip, '203.0.113.7');
  assert.equal(JSON.parse((await run('stop')).stdout).status, 'stopped');
  await until(async () => !(await portOpen(w.socks)));
  await assert.rejects(run('status'), (error) => error.code === 1 && JSON.parse(error.stdout).running === false);
  assert.equal((await w.starts()).length, 1);
});
