import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig, plistPath } from '../src/config.mjs';
import { definition, install, renderPlist, resolveNovnc, uninstall } from '../src/launchd.mjs';
import { expose, isOwnWebRoute, unexpose } from '../src/expose.mjs';
import { doctor, formatReport } from '../src/doctor.mjs';

// A fake Mac: launchctl, lsof and tailscale backed by in-memory state.
async function fakeMac(t, state = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-host-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const mac = { loaded: new Set(), listening: {}, calls: [], serve: { TCP: { 43000: { TCPForward: '10.0.0.2:43000' } } },
    tailscale: { BackendState: 'Running', Self: { DNSName: 'mac.example.ts.net.' } }, onBootstrap: () => {}, ...state };
  const run = async (file, args) => {
    mac.calls.push([file, ...args]);
    if (file === '/usr/sbin/lsof') {
      const port = Number(args[2].slice('-iTCP:'.length));
      const bound = mac.listening[port] ?? [];
      if (!bound.length) { const error = new Error('no listener'); error.code = 1; error.stdout = ''; throw error; }
      return { stdout: bound.map((address, index) => `p${100 + index}\nn${address}`).join('\n') };
    }
    if (file === 'launchctl') {
      const [verb, target] = args;
      if (verb === 'print') { if (!mac.loaded.has(target.split('/').pop())) throw new Error('not found'); return { stdout: '' }; }
      if (verb === 'bootstrap') {
        const label = path.basename(args[2], '.plist');
        mac.loaded.add(label); mac.onBootstrap(label); return { stdout: '' };
      }
      if (verb === 'bootout') { mac.loaded.delete(target.split('/').pop()); return { stdout: '' }; }
    }
    if (file === 'tailscale') {
      if (args[0] === 'status') return { stdout: JSON.stringify(mac.tailscale) };
      if (args[0] === 'serve' && args[1] === 'status') return { stdout: JSON.stringify(mac.serve) };
      const flag = args.find((arg) => arg.startsWith('--tcp=') || arg.startsWith('--https='));
      const port = flag.split('=')[1];
      if (args.includes('off')) {
        delete mac.serve.TCP[port];
        for (const key of Object.keys(mac.serve.Web ?? {})) if (key.endsWith(`:${port}`)) delete mac.serve.Web[key];
      } else if (flag.startsWith('--tcp=')) mac.serve.TCP[port] = { TCPForward: args.at(-1).replace('tcp://', '') };
      else {
        mac.serve.TCP[port] = { HTTPS: true };
        mac.serve.Web = { ...mac.serve.Web, [`mac.example.ts.net:${port}`]: { Handlers: { '/': { Proxy: args.at(-1) } } } };
      }
      return { stdout: '' };
    }
    throw new Error(`Unexpected command: ${file} ${args.join(' ')}`);
  };
  return { home, mac, run };
}

async function fakeChrome(t) {
  const server = http.createServer((request, response) => {
    assert.equal(request.headers.host, 'localhost');
    response.end(JSON.stringify({ Browser: 'Chrome/Test', webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/abc' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return server.address().port;
}

const deps = (run, extra = {}) => ({ run, uid: 501, sleep: async () => {}, startupMs: 50, prepare: async () => {}, ...extra });

test('resolveConfig validates ports and keeps the resident profile apart from cdp-kit host', () => {
  const config = resolveConfig({}, { home: '/Users/a' });
  assert.equal(config.profile, '/Users/a/Library/Application Support/agent-machome/chrome-resident');
  assert.equal(plistPath(config, 'chrome'), '/Users/a/Library/LaunchAgents/ai.agent-machome.chrome.plist');
  assert.throws(() => resolveConfig({ cdpPort: 9223 }), /must differ/);
  assert.throws(() => resolveConfig({ novncPort: 80 }), /1024/);
  assert.throws(() => resolveConfig({ profile: '/' }), /root/);
});

test('the Chrome plist binds CDP to loopback and restarts only after a crash', () => {
  const config = resolveConfig({ profile: '/tmp/a&b' }, { home: '/Users/a' });
  const plist = renderPlist(definition(config, 'chrome'));
  assert.match(plist, /<string>--remote-debugging-address=127\.0\.0\.1<\/string>/);
  assert.match(plist, /<string>--user-data-dir=\/tmp\/a&amp;b<\/string>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\n\s*<false\/>/);
  const novnc = renderPlist(definition({ ...config, websockify: '/bin/ws', web: '/web' }, 'novnc'));
  assert.match(novnc, /<string>127\.0\.0\.1:6080<\/string>\n\s*<string>127\.0\.0\.1:5900<\/string>/);
});

test('resolveNovnc explains how to install missing pieces', async () => {
  const config = resolveConfig({}, { home: '/Users/a' });
  await assert.rejects(resolveNovnc(config, { fileExists: async () => false }), /brew install websockify/);
  const found = await resolveNovnc(config, { fileExists: async (file) => file === '/opt/homebrew/bin/websockify' || file === '/usr/local/share/novnc/vnc.html' });
  assert.equal(found.web, '/usr/local/share/novnc');
});

test('install chrome writes the agent, loads it and waits for loopback CDP', async (t) => {
  const cdpPort = await fakeChrome(t);
  const f = await fakeMac(t);
  f.mac.onBootstrap = () => { f.mac.listening[cdpPort] = [`127.0.0.1:${cdpPort}`]; };
  const config = resolveConfig({ cdpPort }, { home: f.home });
  const result = await install(config, 'chrome', deps(f.run));
  assert.equal(result.browser, 'Chrome/Test');
  assert.ok(f.mac.loaded.has('ai.agent-machome.chrome'));
  assert.match(await fs.readFile(plistPath(config, 'chrome'), 'utf8'), /ai\.agent-machome\.chrome/);
  await assert.rejects(install(config, 'chrome', deps(f.run)), /already exists/);
});

test('install refuses an occupied port and never adopts it', async (t) => {
  const f = await fakeMac(t, { listening: { 9224: ['127.0.0.1:9224'] } });
  const config = resolveConfig({}, { home: f.home });
  await assert.rejects(install(config, 'chrome', deps(f.run)), /already occupied/);
  assert.ok(!f.mac.calls.some((call) => call[1] === 'bootstrap'));
});

test('install rolls back when the service listens beyond loopback', async (t) => {
  const f = await fakeMac(t);
  f.mac.onBootstrap = () => { f.mac.listening[6080] = ['*:6080']; };
  const config = resolveConfig({ websockify: '/bin/ws', web: '/web' }, { home: f.home });
  await assert.rejects(install(config, 'novnc', deps(f.run, { fileExists: async (file) => !file.endsWith('.plist') })), /not loopback only.*unloaded/);
  assert.ok(!f.mac.loaded.has('ai.agent-machome.novnc'));
  await assert.rejects(fs.access(plistPath(config, 'novnc')));
});

test('uninstall removes only plists that mac-host wrote', async (t) => {
  const f = await fakeMac(t);
  const config = resolveConfig({}, { home: f.home });
  await fs.mkdir(config.launchAgents, { recursive: true });
  await fs.writeFile(plistPath(config, 'chrome'), '<plist><string>someone.else</string></plist>');
  await assert.rejects(uninstall(config, 'chrome', deps(f.run)), /does not belong/);
  await fs.writeFile(plistPath(config, 'chrome'), renderPlist(definition(config, 'chrome')));
  f.mac.loaded.add('ai.agent-machome.chrome');
  await uninstall(config, 'chrome', deps(f.run));
  assert.ok(!f.mac.loaded.has('ai.agent-machome.chrome'));
  await assert.rejects(fs.access(plistPath(config, 'chrome')));
});

test('expose publishes loopback services and unexpose removes only its own routes', async (t) => {
  const f = await fakeMac(t, { listening: { 9224: ['127.0.0.1:9224'], 6080: ['127.0.0.1:6080'] } });
  const config = resolveConfig({}, { home: f.home });
  assert.deepEqual(await expose(config, 'chrome', deps(f.run)), { service: 'chrome', endpoint: 'http://mac.example.ts.net:9223', changed: true });
  assert.equal((await expose(config, 'chrome', deps(f.run))).changed, false);
  assert.equal((await expose(config, 'novnc', deps(f.run))).endpoint, 'https://mac.example.ts.net/vnc.html');
  assert.ok(isOwnWebRoute(f.mac.serve, 443, 'http://127.0.0.1:6080'));
  await unexpose(config, 'chrome', deps(f.run));
  await unexpose(config, 'novnc', deps(f.run));
  assert.deepEqual(f.mac.serve.TCP, { 43000: { TCPForward: '10.0.0.2:43000' } });
  assert.ok(!f.mac.calls.some((call) => call.includes('reset')));
});

test('expose and unexpose refuse foreign routes and non-loopback listeners', async (t) => {
  const f = await fakeMac(t, { listening: { 9224: ['*:9224'] } });
  const config = resolveConfig({}, { home: f.home });
  await assert.rejects(expose(config, 'chrome', deps(f.run)), /not loopback only/);
  f.mac.serve.TCP[9223] = { TCPForward: '127.0.0.1:1234' };
  await assert.rejects(expose(config, 'chrome', deps(f.run)), /unowned/);
  await assert.rejects(unexpose(config, 'chrome', deps(f.run)), /did not create/);
  assert.deepEqual(f.mac.serve.TCP[9223], { TCPForward: '127.0.0.1:1234' });
});

test('doctor passes a healthy Mac and fails on Funnel or a public CDP listener', async (t) => {
  const f = await fakeMac(t, { listening: { 22: ['*:22'], 5900: ['*:5900'], 9224: ['127.0.0.1:9224'], 6080: ['127.0.0.1:6080'] } });
  const config = resolveConfig({}, { home: f.home });
  await expose(config, 'chrome', deps(f.run));
  await expose(config, 'novnc', deps(f.run));
  for (const service of ['chrome', 'novnc']) {
    await fs.mkdir(config.launchAgents, { recursive: true });
    await fs.writeFile(plistPath(config, service), 'x');
    f.mac.loaded.add(`ai.agent-machome.${service}`);
  }
  const probed = [];
  const healthy = await doctor(config, deps(f.run, { platform: 'darwin',
    discoverCdp: async () => ({ browser: 'Chrome/Test' }), probeCdp: async (endpoint) => { probed.push(endpoint); } }));
  assert.deepEqual(healthy.counts, { ok: 12, warn: 1, fail: 0, skip: 0 }, formatReport(healthy));
  assert.equal(healthy.ok, true);
  assert.match(healthy.checks.find((check) => check.id === 'vnc:exposure').detail, /tailnet peers can reach VNC directly/);
  assert.deepEqual(probed, ['http://mac.example.ts.net:9223']);

  f.mac.serve.AllowFunnel = { 'mac.example.ts.net:443': true };
  f.mac.listening[9224] = ['*:9224'];
  const broken = await doctor(config, deps(f.run, { platform: 'darwin' }));
  assert.equal(broken.ok, false);
  const failed = broken.checks.filter((check) => check.status === 'fail').map((check) => check.id);
  assert.deepEqual(failed, ['funnel', 'cdp:local']);

  f.mac.serve.TCP[5900] = { TCPForward: '127.0.0.1:5900' };
  const published = await doctor(config, deps(f.run, { platform: 'darwin' }));
  assert.equal(published.checks.find((check) => check.id === 'vnc:exposure').status, 'fail');
});

test('doctor refuses to run off macOS', async () => {
  const report = await doctor(resolveConfig({}, { home: '/x' }), { run: async () => { throw new Error('no'); }, uid: 1, platform: 'linux' });
  assert.equal(report.ok, false);
});
