import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium } from 'playwright-core';
import { checkUrl } from '../src/browser.mjs';
import { configFromEnv, createServer } from '../src/server.mjs';

const fakeSsh = fileURLToPath(new URL('../../agent-ssh/fixtures/fake-ssh.mjs', import.meta.url));

function chromeBinary() {
  const candidates = [process.env.CHROME_BIN, chromium.executablePath(), '/opt/pw-browsers/chromium'];
  const found = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!found) throw new Error('No Chromium found. Run "npx playwright install chromium" or set CHROME_BIN.');
  return found;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// A real headless Chromium with CDP on loopback stands in for the Mac's agent Chrome.
async function agentChrome(t) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-chrome-'));
  const port = await freePort();
  const child = spawn(chromeBinary(), ['--headless=new', '--no-sandbox', '--disable-gpu', `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  let log = '';
  child.stderr.on('data', (chunk) => { log = (log + chunk).slice(-4000); });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(async () => {
    // Chrome's helper processes share its process group; stop them all before removing the profile.
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    await exited;
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const endpoint = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 300; i++) {
    try { const response = await fetch(`${endpoint}/json/version`); if (response.ok) return endpoint; } catch { /* starting */ }
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Chromium did not start (exit ${child.exitCode}). stderr:\n${log}`);
}

async function site(t) {
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    if (request.url.startsWith('/done')) response.end(`<title>Done</title><p>Hello ${new URL(request.url, 'http://x').searchParams.get('name')}</p>`);
    else response.end('<title>Form</title><form action="/done"><label>Name <input name="name"></label><button>Send</button></form>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function connect(t, config, env) {
  const server = createServer(config, { env });
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => { await client.close(); await server.shutdownResources(); });
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { ...result, data: result.content[0].type === 'text' ? (() => { try { return JSON.parse(result.content[0].text); } catch { return result.content[0].text; } })() : undefined };
  };
  return { client, call };
}

test('configuration needs at least one capability and validates URLs', () => {
  assert.throws(() => configFromEnv({}), /AGENT_MACHOME_CDP_ENDPOINT/);
  assert.equal(configFromEnv({ AGENT_MACHOME_CDP_ENDPOINT: 'http://mac:9223' }).ssh, undefined);
  assert.throws(() => checkUrl('file:///etc/passwd'), /http/);
  assert.throws(() => checkUrl('https://user:pw@example.com'), /credentials/);
});

test('only configured tool groups are listed', async (t) => {
  const { client } = await connect(t, { ssh: configFromEnv({ AGENT_SSH_TARGET: 'me@mac', AGENT_SSH_BIN: fakeSsh }).ssh });
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual(names, ['ssh_run', 'ssh_upload', 'ssh_download']);
});

test('browser tools drive a real Chrome over CDP and touch only their own tabs', async (t) => {
  const endpoint = await agentChrome(t);
  const origin = await site(t);
  const { client, call } = await connect(t, { cdpEndpoint: endpoint });
  assert.equal((await client.listTools()).tools.length, 8);

  const opened = await call('browser_open', { url: `${origin}/` });
  assert.deepEqual(opened.data, { tab: 't1', url: `${origin}/`, title: 'Form' });
  const snapshot = await call('browser_snapshot', { tab: 't1' });
  assert.match(snapshot.data.snapshot, /textbox "Name"/);
  await call('browser_type', { tab: 't1', selector: 'role=textbox[name="Name"]', text: 'Agent' });
  const clicked = await call('browser_click', { tab: 't1', selector: 'role=button[name="Send"]' });
  assert.equal(clicked.isError, undefined);
  const page = await call('browser_snapshot', { tab: 't1' });
  assert.match(page.data.snapshot, /Hello Agent/);
  const shot = await call('browser_screenshot', { tab: 't1' });
  assert.equal(shot.content[0].type, 'image');
  assert.equal(Buffer.from(shot.content[0].data, 'base64').subarray(1, 4).toString(), 'PNG');

  const before = await (await fetch(`${endpoint}/json/list`)).json();
  assert.ok(before.some((target) => target.url === 'about:blank'), 'the pre-existing tab is still there');
  const foreign = await call('browser_snapshot', { tab: 't99' });
  assert.equal(foreign.isError, true);
  assert.match(foreign.content[0].text, /Only tabs opened with browser_open/);
  assert.equal((await call('browser_open', { url: 'file:///etc/passwd' })).isError, true);

  await call('browser_close', { tab: 't1' });
  assert.deepEqual((await call('browser_tabs')).data, []);
  const after = await (await fetch(`${endpoint}/json/list`)).json();
  assert.ok(after.some((target) => target.url === 'about:blank'), 'closing our tab left the other tab alone');
});

test('ssh tools run commands and move files through agent-ssh', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-ssh-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const env = { ...process.env, AGENT_SSH_TARGET: 'me@mac', AGENT_SSH_BIN: fakeSsh };
  const { call } = await connect(t, configFromEnv(env), env);

  const ok = await call('ssh_run', { command: 'echo out; echo err >&2' });
  assert.deepEqual(ok.data, { exit_code: 0, timed_out: false, stdout: 'out\n', stderr: 'err\n' });
  const failed = await call('ssh_run', { command: 'exit 5' });
  assert.equal(failed.isError, true);
  assert.equal(failed.data.exit_code, 5);
  const big = await call('ssh_run', { command: 'head -c 200000 /dev/zero | tr "\\0" a' });
  assert.match(big.data.stdout, /\[134464 more bytes truncated\]$/);

  const local = path.join(directory, 'a.txt');
  await fs.writeFile(local, 'payload');
  const remote = path.join(directory, 'b.txt');
  assert.equal((await call('ssh_upload', { local_path: local, remote_path: remote })).data.bytes, 7);
  assert.equal(await fs.readFile(remote, 'utf8'), 'payload');
  const back = path.join(directory, 'c.txt');
  await call('ssh_download', { remote_path: remote, local_path: back });
  assert.equal(await fs.readFile(back, 'utf8'), 'payload');
});
