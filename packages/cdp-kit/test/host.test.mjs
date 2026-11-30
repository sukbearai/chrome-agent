import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { runHost, validateHostOptions } from '../src/host.mjs';
import { acquireLock, prepareProfile } from '../src/profile.mjs';
import { requireFreeRoute } from '../src/serve.mjs';

async function fixture(t, behavior = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cdp-kit-test-'));
  const server = http.createServer((request, response) => {
    assert.equal(request.headers.host, 'localhost');
    response.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/test' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const cdpPort = server.address().port;
  const tailnetPort = cdpPort === 9323 ? 9325 : 9323;
  const config = { profile: path.join(directory, 'profile'), cdpPort, tailnetPort };
  const state = { serve: { TCP: { 43000: { TCPForward: '10.0.0.2:43000' } }, ...behavior.serve }, calls: [], kills: [], spawned: false };
  const controller = new AbortController();
  const child = new EventEmitter();
  child.pid = 12345;
  child.kill = (signal) => { state.kills.push(signal); child.emit('exit', 0, signal); return true; };
  const dependencies = {
    platform: 'darwin', signal: controller.signal, lockRoot: path.join(directory, 'locks'),
    monitorMs: 5, startupMs: 40, graceMs: 5,
    spawnBrowser: (args) => { state.spawned = true; state.args = args; return child; },
    run: async (file, args) => {
      state.calls.push([file, ...args]);
      if (file === '/usr/sbin/lsof') {
        return { stdout: behavior.occupied ? 'p999\nn127.0.0.1:' + cdpPort :
          state.spawned && !behavior.noListener ? `p${child.pid}\nn${behavior.wildcard ? '*' : '127.0.0.1'}:${cdpPort}` : '' };
      }
      if (args[0] === 'status') return { stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'host.example.ts.net.' } }) };
      if (args[1] === 'status') return { stdout: JSON.stringify(state.serve) };
      if (args.includes('--bg')) {
        state.serve.TCP[tailnetPort] = { TCPForward: `127.0.0.1:${cdpPort}` };
        if (behavior.serveFailure) throw new Error('Serve command timed out after applying configuration');
      } else if (args.includes('off')) delete state.serve.TCP[tailnetPort];
      else throw new Error(`Unexpected command: ${file} ${args}`);
      return { stdout: '' };
    },
    ready: behavior.ready ?? (() => controller.abort()),
  };
  return { directory, config, dependencies, state, child, controller };
}

test('foreground host removes only its route and terminates only its child on shutdown', async (t) => {
  const f = await fixture(t);
  await runHost(f.config, f.dependencies);
  assert.deepEqual(f.state.serve, { TCP: { 43000: { TCPForward: '10.0.0.2:43000' } } });
  assert.deepEqual(f.state.kills, ['SIGTERM']);
  assert.ok(f.state.args.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(f.state.args.includes(`--user-data-dir=${f.config.profile}`));
  await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
  assert.equal(f.state.calls.filter((call) => call.includes('off')).length, 1);
});

test('a browser exit stops the host and cleans its route without killing any other process', async (t) => {
  const f = await fixture(t);
  f.dependencies.ready = () => f.child.emit('exit', 0);
  await runHost(f.config, f.dependencies);
  assert.deepEqual(f.state.kills, []);
  assert.equal(f.state.serve.TCP[f.config.tailnetPort], undefined);
});

test('partial Serve failure rolls back the matching route and owned browser', async (t) => {
  const f = await fixture(t, { serveFailure: true });
  await assert.rejects(runHost(f.config, f.dependencies), /timed out after applying/);
  assert.equal(f.state.serve.TCP[f.config.tailnetPort], undefined);
  assert.ok(f.state.serve.TCP[43000]);
  assert.deepEqual(f.state.kills, ['SIGTERM']);
});

test('listener startup failures clean the child before Serve exposure', async (t) => {
  for (const behavior of [{ wildcard: true }, { noListener: true }]) {
    const f = await fixture(t, behavior);
    await assert.rejects(runHost(f.config, f.dependencies), /refusing exposure|startup timed out/);
    assert.deepEqual(f.state.kills, ['SIGTERM']);
    assert.ok(!f.state.calls.some((call) => call.includes('--bg')));
  }
});

test('occupied ports and existing mappings are refused before spawning', async (t) => {
  const occupied = await fixture(t, { occupied: true });
  await assert.rejects(runHost(occupied.config, occupied.dependencies), /already occupied/);
  assert.equal(occupied.state.spawned, false);
  for (const serve of [
    { TCP: { 9323: { TCPForward: '127.0.0.1:9224' } } },
    { Web: { 'host.ts.net:9323': { Handlers: {} } } },
    { AllowFunnel: { 'host.ts.net:9323': true } },
    { Services: { 'svc:example': { TCP: { 9323: { HTTPS: true } } } } },
    { Foreground: { abc: { TCP: { 9323: { TCPForward: '127.0.0.1:9224' } } } } },
  ]) assert.throws(() => requireFreeRoute(serve, 9323), /unowned/);
  const existing = await fixture(t, { serve: { TCP: { 9323: { TCPForward: '127.0.0.1:1' } } } });
  existing.state.serve.TCP[existing.config.tailnetPort] = { TCPForward: `127.0.0.1:${existing.config.cdpPort}` };
  await assert.rejects(runHost(existing.config, existing.dependencies), /unowned/);
  assert.equal(existing.state.spawned, false);
});

test('route drift stops the owned browser but leaves the foreign mapping untouched', async (t) => {
  const f = await fixture(t);
  f.dependencies.ready = () => { f.state.serve.TCP[f.config.tailnetPort] = { TCPForward: '127.0.0.1:5555' }; };
  await assert.rejects(runHost(f.config, f.dependencies), /route changed/);
  assert.deepEqual(f.state.kills, ['SIGTERM']);
  assert.equal(f.state.serve.TCP[f.config.tailnetPort].TCPForward, '127.0.0.1:5555');
  assert.ok(!f.state.calls.some((call) => call.includes('off')));
});

test('profile locks are exclusive and existing unmarked browser data is refused', async (t) => {
  const f = await fixture(t);
  const lock = `${f.config.profile}.cdp-kit-lock`;
  const release = await acquireLock(lock);
  await assert.rejects(acquireLock(lock), /No automatic takeover/);
  await fs.mkdir(f.config.profile);
  await fs.writeFile(path.join(f.config.profile, 'Local State'), '{}');
  await assert.rejects(prepareProfile(f.config.profile), /existing unmarked profile/);
  await release();
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
});

test('unconfirmed Chrome exit retains its profile lock for diagnosis', async (t) => {
  const f = await fixture(t, { wildcard: true });
  f.child.kill = (signal) => { f.state.kills.push(signal); return true; };
  await assert.rejects(runHost(f.config, f.dependencies), /profile lock retained/);
  assert.deepEqual(f.state.kills, ['SIGTERM', 'SIGKILL']);
  assert.ok(await fs.stat(`${f.config.profile}.cdp-kit-lock`));
});

test('invalid configuration fails before command or filesystem side effects', async () => {
  for (const value of [{ cdpPort: 22 }, { cdpPort: 9223 }, { tailnetPort: NaN }, { profile: '' }, { url: 'file:///tmp/x' }, { url: 'https://u:p@example.com' }]) {
    assert.throws(() => validateHostOptions(value));
  }
  await assert.rejects(runHost({ cdpPort: 1 }, { run: () => assert.fail('command executed') }), /cdpPort/);
});

test('cancellation during preflight does not start Chrome or publish a route afterward', async (t) => {
  for (const cancelAt of [2, 4]) {
    const f = await fixture(t);
    const run = f.dependencies.run;
    let listenerChecks = 0;
    f.dependencies.run = async (file, args) => {
      const result = await run(file, args);
      if (file === '/usr/sbin/lsof' && ++listenerChecks === cancelAt) f.controller.abort();
      return result;
    };
    await assert.rejects(runHost(f.config, f.dependencies), { name: 'AbortError' });
    assert.equal(f.state.calls.some((call) => call.includes('--bg')), false);
    if (cancelAt === 2) assert.equal(f.state.spawned, false);
  }
});
