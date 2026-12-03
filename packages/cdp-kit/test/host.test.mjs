import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter, once } from 'node:events';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { runHost, validateHostOptions } from '../src/host.mjs';
import { acquireLock, prepareProfile, supportDirectory } from '../src/profile.mjs';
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
    spawnBrowser: (file, args, options) => {
      state.spawned = true; state.file = file; state.args = args; state.options = options;
      return child;
    },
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
  assert.deepEqual(new Set(f.state.calls.map(([file]) => file)), new Set(['/usr/sbin/lsof', 'tailscale']));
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

async function windowsFixture(t, behavior = {}) {
  const f = await fixture(t);
  const { directory, config, dependencies, state, child } = f;
  const env = { ProgramW6432: path.join(directory, 'Native Program Files'), ProgramFiles: path.join(directory, 'Program Files'),
    'ProgramFiles(x86)': path.join(directory, 'Program Files (x86)'), LOCALAPPDATA: path.join(directory, 'Local') };
  const candidates = Object.values(env).map((root) => path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  for (const file of candidates) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '');
  }
  const tailscale = path.join(env.ProgramW6432, 'Tailscale', 'tailscale.exe');
  await fs.mkdir(path.dirname(tailscale));
  await fs.writeFile(tailscale, '');
  env.SystemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  dependencies.platform = 'win32';
  dependencies.env = env;
  dependencies.windowsCensusMs = 250;
  dependencies.runSync = (file, args) => {
    assert.equal(file, path.win32.join(env.SystemRoot, 'System32', 'taskkill.exe'));
    assert.deepEqual(args, ['/PID', String(child.pid), '/T', '/F']);
    state.stops.push('force');
    if (behavior.stopError === 'force') return { status: 5, stderr: Buffer.from('access denied') };
    if (!behavior.stubborn && !behavior.ignoreForce) child.emit('exit', 0);
    return { status: 0 };
  };
  const run = dependencies.run;
  const { cdpPort } = config;
  let snapshots = 0;
  state.stops = [];
  state.censuses = 0;
  state.unrefs = 0;
  child.unref = () => { state.unrefs++; };
  if (behavior.stubborn) child.kill = (signal) => { state.kills.push(signal); return false; };
  dependencies.run = async (file, args, options) => {
    if (path.win32.basename(file) === 'netstat.exe') {
      assert.deepEqual(args, ['-ano']);
      const rows = [
        `  TCP    127.0.0.1:1432   127.0.0.1:${cdpPort}   ESTABLISHED   777`,
        `  TCP    127.0.0.1:${cdpPort}   127.0.0.1:1432   ESTABLISHED   777`,
        `  UDP    0.0.0.0:${cdpPort}   *:*   888`,
      ];
      if (behavior.occupied) rows.push(`  TCP    [::]:${cdpPort}   [::]:0   LISTENING   777`);
      if (state.spawned) {
        rows.push(`  TCP    127.0.0.1:${cdpPort}   0.0.0.0:0   ${behavior.listenerState ?? 'LISTENING'}   ${behavior.pid ?? child.pid}`);
        if (++snapshots >= (behavior.drift ? 2 : 1) && behavior.extraAddress) {
          const peer = behavior.extraAddress.startsWith('[') ? '[::]:0' : '0.0.0.0:0';
          rows.push(`  TCP    ${behavior.extraAddress}:${cdpPort}   ${peer}   LISTENING   ${child.pid}`);
        }
      }
      return { stdout: rows.join('\r\n') };
    }
    if (path.win32.basename(file) === 'powershell.exe') {
      const script = args.at(-1);
      assert.doesNotMatch(script, /taskkill/i);
      if (script.includes('CloseMainWindow')) {
        assert.ok(script.includes(`ProcessId = ${child.pid} AND ParentProcessId = ${process.pid}`));
        assert.match(script, /CommandLine -notmatch \$arg/);
        state.stops.push('close');
        if (behavior.stopError === 'close') throw new Error('PowerShell timed out');
        if (!behavior.stubborn && !behavior.ignoreClose) child.emit('exit', 0);
        return { stdout: '' };
      }
      assert.equal(options.env.CDP_KIT_PROFILE, config.profile);
      assert.match(script, /Get-CimInstance Win32_Process -Filter \$env:CDP_KIT_IMAGES -Property ProcessId,CommandLine/);
      assert.equal(script.match(/Get-CimInstance/g).length, 1);
      if (state.spawned) state.censuses++;
      if (state.spawned && behavior.censusError) throw new Error('Process query failed');
      if (state.spawned && behavior.invalidCensus) return { stdout: '' };
      const profileUsers = state.spawned ? behavior.profileUsers?.(state.censuses) ?? [] : behavior.busy ? [777] : [];
      const rows = state.spawned ? behavior.after?.(state.censuses) ?? [] : [];
      for (const row of rows) {
        if (options.env.CDP_KIT_IMAGES.includes(`Name = '${row.name}'`) && row.profile === config.profile) profileUsers.push(row.pid);
      }
      return { stdout: JSON.stringify({ profileUsers }) };
    }
    return run(file, args, options);
  };
  return { ...f, candidates, env, tailscale };
}

test('Windows host publishes only its loopback listener and closes the owned browser on shutdown', async (t) => {
  const f = await windowsFixture(t);
  let ready;
  f.dependencies.ready = (event) => { ready = event; f.controller.abort(); };
  await runHost(f.config, f.dependencies);
  assert.equal(ready.chromePid, f.child.pid);
  assert.equal(ready.endpoint, `http://host.example.ts.net:${f.config.tailnetPort}`);
  assert.equal(f.state.file, f.candidates[0]);
  assert.equal(f.state.options.detached, true);
  assert.ok(f.state.args.includes(`--user-data-dir=${f.config.profile}`));
  assert.ok(f.state.args.includes('--remote-debugging-address=127.0.0.1'));
  assert.deepEqual(f.state.stops, ['close']);
  assert.deepEqual(f.state.kills, []);
  assert.deepEqual(f.state.serve.TCP, { 43000: { TCPForward: '10.0.0.2:43000' } });
  assert.ok(f.state.calls.some((call) => call.includes('--bg')));
  assert.equal(f.state.calls.filter((call) => call.includes('off')).length, 1);
  await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(f.dependencies.lockRoot, `serve-${f.config.tailnetPort}.lock`)), { code: 'ENOENT' });
});

test('Windows checks a busy profile under its lock before touching the directory or spawning', async (t) => {
  const f = await windowsFixture(t, { busy: true });
  const run = f.dependencies.run;
  f.dependencies.run = async (file, args, options) => {
    if (path.win32.basename(file) === 'powershell.exe') {
      assert.ok((await fs.stat(`${f.config.profile}.cdp-kit-lock`)).isDirectory());
    }
    return run(file, args, options);
  };
  await assert.rejects(runHost(f.config, f.dependencies), /profile is already in use/i);
  assert.equal(f.state.spawned, false);
  assert.deepEqual(f.state.stops, []);
  assert.ok(!f.state.calls.some((call) => call.includes('--bg')));
  for (const name of [f.config.profile, `${f.config.profile}.cdp-kit-lock`,
    path.join(f.dependencies.lockRoot, `serve-${f.config.tailnetPort}.lock`)]) {
    await assert.rejects(fs.stat(name), { code: 'ENOENT' });
  }
});

test('Windows releases the profile while an unrelated post-launch orphan is still alive', async (t) => {
  const orphan = { name: 'ping.exe', pid: 830, parent: 840, born: '2026-01-03T01:00:00.0000000Z' };
  const f = await windowsFixture(t, { after: () => [orphan] });
  await runHost(f.config, f.dependencies);
  assert.equal(f.state.censuses, 1);
  assert.deepEqual(f.state.stops, ['close']);
  assert.deepEqual(f.state.kills, []);
  await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
});

test('Windows releases the profile when another process reuses the exited Chrome PID', async (t) => {
  const f = await windowsFixture(t, { after: () => [
    { name: 'chrome.exe', pid: f.child.pid, parent: 840, born: '2026-01-04T01:00:00.0000000Z', profile: 'another profile' },
  ] });
  f.dependencies.ready = () => f.child.emit('exit', 0);
  await runHost(f.config, f.dependencies);
  assert.equal(f.state.censuses, 1);
  assert.deepEqual(f.state.stops, []);
  assert.deepEqual(f.state.kills, []);
  await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
});

test('Windows waits for profile users to exit but ignores a remaining updater', async (t) => {
  const updater = { name: 'updater.exe', pid: 801, parent: 12345 };
  const f = await windowsFixture(t, { after: (attempt) => attempt <= 2 ?
    [updater, { name: 'chrome.exe', pid: 777, profile: f.config.profile }] : [updater] });
  f.dependencies.windowsCensusMs = 1000;
  await runHost(f.config, f.dependencies);
  assert.equal(f.state.censuses, 3);
  assert.deepEqual(f.state.stops, ['close']);
  assert.deepEqual(f.state.kills, []);
  await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
});

test('Windows retains the lock and lists every persistent profile user PID', async (t) => {
  const f = await windowsFixture(t, { profileUsers: () => [777, 888] });
  await assert.rejects(runHost(f.config, f.dependencies), (error) =>
    /profile lock retained/.test(error.message) && /\b777\b/.test(error.message) && /\b888\b/.test(error.message));
  assert.ok((await fs.stat(`${f.config.profile}.cdp-kit-lock`)).isDirectory());
  assert.equal(f.state.serve.TCP[f.config.tailnetPort], undefined);
  assert.ok(f.state.censuses >= 2);
});

test('Windows falls back to the Node child handle and reports failed close or taskkill commands', async (t) => {
  for (const stopError of ['close', 'force']) {
    const f = await windowsFixture(t, { stopError, ignoreClose: true, ignoreForce: true });
    await assert.rejects(runHost(f.config, f.dependencies), stopError === 'close' ? /PowerShell timed out/ : /code 5: access denied/);
    assert.equal(f.state.kills.length, 1);
    assert.equal(f.state.censuses, 1);
    assert.deepEqual(f.state.stops, ['close', 'force']);
    assert.equal(f.state.serve.TCP[f.config.tailnetPort], undefined);
    await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
  }
  const f = await windowsFixture(t, { stopError: 'close', ignoreForce: true, censusError: true });
  await assert.rejects(runHost(f.config, f.dependencies), (error) =>
    /PowerShell timed out/.test(error.message) && /Process query failed/.test(error.message) && /profile lock retained/.test(error.message));
  assert.equal(f.state.kills.length, 1);
  assert.ok((await fs.stat(`${f.config.profile}.cdp-kit-lock`)).isDirectory());
});

test('Windows releases the CLI process reference after bounded attempts on an unconfirmed child', async (t) => {
  const f = await windowsFixture(t, { stubborn: true, stopError: 'force', profileUsers: () => [777] });
  await assert.rejects(runHost(f.config, f.dependencies), (error) =>
    /profile lock retained/.test(error.message) && error.message.includes(`PID ${f.child.pid}`) &&
    /command line/i.test(error.message) && /owner\.json/.test(error.message) && /\b777\b/.test(error.message));
  assert.ok(f.state.kills.length > 0);
  assert.equal(f.state.unrefs, 1);
  assert.ok(f.state.censuses > 0);
  assert.ok((await fs.stat(`${f.config.profile}.cdp-kit-lock`)).isDirectory());
});

test('Windows refuses conflicting IPv4, IPv6 and foreign PID listeners before publishing', async (t) => {
  for (const behavior of [{ extraAddress: '0.0.0.0' }, { extraAddress: '[::]' }, { extraAddress: '[::1]' },
    { extraAddress: '192.0.2.1' }, { pid: 999 }, { extraAddress: '[::]', drift: true }]) {
    const f = await windowsFixture(t, behavior);
    await assert.rejects(runHost(f.config, f.dependencies), /refusing exposure|changed before Serve/);
    assert.deepEqual(f.state.stops, ['close']);
    assert.ok(!f.state.calls.some((call) => call.includes('--bg')));
  }
  const f = await windowsFixture(t, { occupied: true });
  await assert.rejects(runHost(f.config, f.dependencies), /already occupied/);
  assert.equal(f.state.spawned, false);
  assert.deepEqual(f.state.stops, []);
});

test('Windows takes the PID after a localized listener state and refuses malformed decimal PIDs', async (t) => {
  const localized = await windowsFixture(t, { listenerState: 'EN ESCUCHA' });
  await runHost(localized.config, localized.dependencies);
  assert.ok(localized.state.calls.some((call) => call.includes('--bg')));
  for (const pid of ['', 'unknown', '12345.0', '12345e0', '0x3039']) {
    const f = await windowsFixture(t, { pid });
    await assert.rejects(runHost(f.config, f.dependencies), /refusing exposure/);
    assert.ok(!f.state.calls.some((call) => call.includes('--bg')));
  }
});

test('Windows invokes system tools by their absolute System32 paths', async (t) => {
  const f = await windowsFixture(t, { ignoreClose: true });
  f.env.SystemRoot = 'D:\\Test Windows';
  const system32 = path.win32.join(f.env.SystemRoot, 'System32');
  const commands = new Set();
  const run = f.dependencies.run;
  f.dependencies.run = async (file, args, options) => {
    commands.add(file);
    return run(file, args, options);
  };
  await runHost(f.config, f.dependencies);
  assert.deepEqual(commands, new Set([f.tailscale, path.win32.join(system32, 'netstat.exe'),
    path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')]));
  assert.deepEqual(f.state.stops, ['close', 'force']);
  for (const root of ['', 'relative', '\\Windows', '/Windows', 'C:Windows', '\\\\server\\share\\Windows']) {
    const invalid = await windowsFixture(t);
    invalid.env.SystemRoot = root;
    await assert.rejects(runHost(invalid.config, invalid.dependencies), /SystemRoot.*absolute/);
    assert.equal(invalid.state.spawned, false);
    assert.deepEqual(invalid.state.calls, []);
  }
});

test('Windows escalates a refused window close only while its child is alive', async (t) => {
  const f = await windowsFixture(t, { ignoreClose: true });
  await runHost(f.config, f.dependencies);
  assert.deepEqual(f.state.stops, ['close', 'force']);
  await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
  const closed = await windowsFixture(t);
  closed.dependencies.ready = () => closed.child.emit('exit', 0);
  await runHost(closed.config, closed.dependencies);
  assert.deepEqual(closed.state.stops, []);
  assert.equal(closed.state.serve.TCP[closed.config.tailnetPort], undefined);
  await assert.rejects(fs.stat(`${closed.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
});

test('Windows uses one synchronous taskkill and preserves its status and both streams on timeout', async (t) => {
  for (const [status, expected] of [[91, 'code 91'], [null, 'no exit code']]) {
    const f = await windowsFixture(t, { ignoreClose: true });
    let attempts = 0;
    f.dependencies.runSync = (file, args, options) => {
      attempts++;
      assert.equal(file, path.win32.join(f.env.SystemRoot, 'System32', 'taskkill.exe'));
      assert.deepEqual(args, ['/PID', String(f.child.pid), '/T', '/F']);
      assert.ok(options.timeout > 0 && options.windowsHide);
      return { status, error: Object.assign(new Error('taskkill timed out'), { code: 'ETIMEDOUT' }),
        stdout: Buffer.from('partial stdout'), stderr: Buffer.from('partial stderr') };
    };
    await assert.rejects(runHost(f.config, f.dependencies), (error) =>
      [expected, 'timed out', 'partial stdout', 'partial stderr'].every((part) => error.message.includes(part)));
    assert.equal(attempts, 1);
    assert.deepEqual(f.state.stops, ['close']);
    assert.deepEqual(f.state.kills, [undefined]);
    await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
  }
});

test('Windows waits for a successful forced stop to signal exit throughout the configured grace period', async (t) => {
  const f = await windowsFixture(t, { stubborn: true });
  f.dependencies.graceMs = 1600;
  const runSync = f.dependencies.runSync;
  f.dependencies.runSync = (...args) => {
    const result = runSync(...args);
    setTimeout(() => f.child.emit('exit', 0), 1150);
    return result;
  };
  await runHost(f.config, f.dependencies);
  assert.deepEqual(f.state.stops, ['close', 'force']);
  assert.deepEqual(f.state.kills, []);
  await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
});

test('Windows reports the last observed profile user when the final inventory times out', async (t) => {
  const f = await windowsFixture(t, { profileUsers: () => [777] });
  const run = f.dependencies.run;
  f.dependencies.run = async (file, args, options) => {
    const result = await run(file, args, options);
    if (f.state.censuses > 1 && path.win32.basename(file) === 'powershell.exe') {
      throw Object.assign(new Error('test native process was killed'), { killed: true, signal: 'SIGTERM' });
    }
    return result;
  };
  await assert.rejects(runHost(f.config, f.dependencies), (error) =>
    /profile lock retained/.test(error.message) && /using the profile: 777/.test(error.message) && /PowerShell timed out/.test(error.message));
  assert.ok((await fs.stat(`${f.config.profile}.cdp-kit-lock`)).isDirectory());
});

test('Windows retains the profile lock when the child or its profile cannot be confirmed stopped', async (t) => {
  for (const behavior of [{ stubborn: true }, { profileUsers: () => [777] }, { censusError: true }, { invalidCensus: true }]) {
    const f = await windowsFixture(t, behavior);
    await assert.rejects(runHost(f.config, f.dependencies), /profile lock retained/);
    assert.ok((await fs.stat(`${f.config.profile}.cdp-kit-lock`)).isDirectory());
    assert.equal(f.state.serve.TCP[f.config.tailnetPort], undefined);
    await assert.rejects(fs.stat(path.join(f.dependencies.lockRoot, `serve-${f.config.tailnetPort}.lock`)), { code: 'ENOENT' });
  }
});

test('Windows releases both locks if spawning was cancelled before a PID existed', async (t) => {
  const f = await windowsFixture(t);
  f.dependencies.spawnBrowser = () => {
    f.child.pid = undefined;
    f.controller.abort();
    setImmediate(() => f.child.emit('error', new Error('spawn failed')));
    return f.child;
  };
  await assert.rejects(runHost(f.config, f.dependencies), { name: 'AbortError' });
  await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(f.dependencies.lockRoot, `serve-${f.config.tailnetPort}.lock`)), { code: 'ENOENT' });
  assert.deepEqual(f.state.stops, []);
  assert.ok(!f.state.calls.some((call) => call.includes('--bg')));
});

test('Windows refuses daily Chrome and Chromium profiles including mixed-case descendants', async (t) => {
  const f = await windowsFixture(t);
  for (const name of ['Chrome', 'Chrome Beta', 'Chrome Dev', 'Chrome SxS', 'Chrome for Testing'].map((channel) => path.join('Google', channel)).concat('Chromium')) {
    for (const suffix of ['User Data', path.join('uSeR DaTa', 'Default', 'nested')]) {
      const profile = path.join(f.env.LOCALAPPDATA, name, suffix);
      await assert.rejects(runHost({ ...f.config, profile }, f.dependencies), /normal Chrome\/Chromium/);
      await assert.rejects(fs.stat(path.join(f.env.LOCALAPPDATA, name, 'uSeR DaTa')), { code: 'ENOENT' });
    }
  }
  assert.equal(f.state.spawned, false);
  const root = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA, 'chrome-agent') :
    path.join(os.homedir(), 'Library/Application Support/chrome-agent');
  assert.equal(supportDirectory, root);
  assert.equal(validateHostOptions({}).profile, path.join(root, 'chrome'));
});

test('Chrome discovery follows Windows install order and reports missing installations', async (t) => {
  for (let missing = 0; missing <= 4; missing++) {
    const f = await windowsFixture(t);
    for (const file of f.candidates.slice(0, missing)) await fs.unlink(file);
    if (missing < f.candidates.length) {
      await runHost(f.config, f.dependencies);
      assert.equal(f.state.file, f.candidates[missing]);
    } else {
      await assert.rejects(runHost(f.config, f.dependencies), /Chrome.*--chrome-path/);
      assert.equal(f.state.spawned, false);
    }
  }
});

test('Windows resolves Tailscale in install order then searches only absolute PATH directories outside cwd', async (t) => {
  const f = await windowsFixture(t);
  const cwd = process.cwd();
  const current = path.join(f.directory, 'current');
  const relative = path.join(current, 'relative');
  const bin = path.join(f.directory, 'extra bin');
  const programFiles = path.join(f.env.ProgramFiles, 'Tailscale');
  for (const dir of [current, relative, bin, programFiles]) {
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'tailscale.exe'), '');
  }
  // A link to the current directory must be skipped like the directory itself.
  const alias = path.join(f.directory, 'alias');
  await fs.symlink(current, alias, 'junction');
  process.chdir(current);
  try {
    const rooted = path.sep === '\\' ? relative.slice(path.parse(relative).root.length - 1) : '';
    f.env.Path = ['.', '', 'relative', rooted, current, `${current}${path.sep}.`, alias, `"${bin}"`].join(';');
    for (const expected of [f.tailscale, path.join(programFiles, 'tailscale.exe'), path.join(bin, 'tailscale.exe')]) {
      f.state.calls.length = 0;
      f.state.spawned = false;
      const controller = new AbortController();
      f.dependencies.signal = controller.signal;
      f.dependencies.ready = () => controller.abort();
      await runHost(f.config, f.dependencies);
      assert.deepEqual(new Set(f.state.calls.map(([file]) => file)), new Set([expected]));
      await fs.unlink(expected);
    }
    f.state.spawned = false;
    f.state.calls.length = 0;
    f.dependencies.signal = undefined;
    await assert.rejects(runHost(f.config, f.dependencies), /install Tailscale/i);
    assert.deepEqual(f.state.calls, []);
    assert.equal(f.state.spawned, false);
  } finally { process.chdir(cwd); }
});

test('Windows refuses junctions into daily profiles before creating directories for a lock', async (t) => {
  const f = await windowsFixture(t);
  const daily = path.join(f.env.LOCALAPPDATA, 'Chromium', 'User Data');
  const alias = path.join(f.directory, 'alias');
  await fs.mkdir(daily, { recursive: true });
  await fs.symlink(daily, alias, 'junction');
  await assert.rejects(runHost({ ...f.config, profile: path.join(alias, 'unused', 'nested') }, f.dependencies), /normal Chrome\/Chromium/);
  assert.deepEqual(await fs.readdir(daily), []);

  const relocated = path.join(f.directory, 'relocated');
  const chromeData = path.join(f.env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data');
  await fs.mkdir(relocated);
  await fs.symlink(relocated, chromeData, 'junction');
  await assert.rejects(runHost({ ...f.config, profile: path.join(relocated, 'nested') }, f.dependencies), /normal Chrome\/Chromium/);
  assert.deepEqual(await fs.readdir(relocated), []);
  assert.equal(f.state.spawned, false);
});

test('--chrome-path selects an existing file and rejects missing paths and directories on both hosts', async (t) => {
  for (const platform of ['darwin', 'win32']) {
    const f = platform === 'win32' ? await windowsFixture(t) : await fixture(t);
    const chromePath = path.join(f.directory, 'custom chrome.exe');
    for (const invalid of ['', f.directory, chromePath]) {
      await assert.rejects(runHost({ ...f.config, chromePath: invalid }, f.dependencies), /--chrome-path/);
      assert.equal(f.state.spawned, false);
      assert.deepEqual(f.state.calls, []);
    }
    await fs.writeFile(chromePath, '');
    await runHost({ ...f.config, chromePath }, f.dependencies);
    assert.equal(f.state.file, chromePath);
  }
  await assert.rejects(runHost({}, { platform: 'linux' }), /macOS and Windows/);
});

test('Windows PowerShell counts only node.exe processes with the exact spaced profile argument', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const f = await windowsFixture(t);
  f.config.profile = path.join(f.directory, 'profile with spaces');
  f.config.chromePath = process.execPath;
  const owned = [];
  async function start(arg) {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', '--', ...arg], {
      argv0: `"${process.execPath}"`, windowsVerbatimArguments: true, stdio: 'ignore', windowsHide: true,
    });
    const exited = once(child, 'exit');
    owned.push({ child, exited });
    await once(child, 'spawn');
    return child;
  }
  t.after(async () => {
    for (const { child, exited } of owned) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  });
  const arg = '--user-data-dir=';
  const other = await start([]);
  const sibling = await start([`"${arg}${f.config.profile}-other"`]);
  // Without quotes, the first space terminates the directory argument.
  const split = await start([arg + f.config.profile]);
  const users = [];
  for (const value of [`"${arg}${f.config.profile}"`, `${arg}"${f.config.profile}"`,
    `"${arg}${f.config.profile.toUpperCase()}///"`, `${arg}"${f.config.profile}\\\\"`]) {
    users.push(await start([value]));
  }
  let profileUsers;
  let censusCommand;
  const run = f.dependencies.run;
  f.dependencies.run = async (file, args, options) => {
    if (path.win32.basename(file) !== 'powershell.exe') return run(file, args, options);
    censusCommand = { file, args, env: options.env };
    const result = await promisify(execFile)(file, args, { ...options, windowsHide: true, timeout: 10000 });
    profileUsers = JSON.parse(result.stdout).profileUsers;
    return result;
  };
  f.dependencies.spawnBrowser = () => { throw new Error('test reached spawn with an idle profile'); };
  while (users.length) {
    await assert.rejects(runHost(f.config, f.dependencies), /profile is already in use/i);
    assert.deepEqual(new Set(profileUsers), new Set(users.map((child) => child.pid)));
    const child = users.pop();
    const { exited } = owned.find((item) => item.child === child);
    child.kill();
    await exited;
  }
  await assert.rejects(runHost(f.config, f.dependencies), /test reached spawn with an idle profile/);
  assert.deepEqual(profileUsers, []);
  for (const child of [other, sibling, split]) {
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  }
  // Use a unique argument even when the machine's TEMP directory contains spaces.
  const plain = `C:\\${path.basename(f.directory)}`;
  const unquoted = await start([arg + plain + '/']);
  const { file, args, env } = censusCommand;
  const result = await promisify(execFile)(file, args, { env: { ...env, CDP_KIT_PROFILE: plain }, windowsHide: true });
  assert.deepEqual(JSON.parse(result.stdout).profileUsers, [unquoted.pid]);
});

test('Windows PowerShell ignores an unreadable browser and a different profile at the exited root PID', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const f = await windowsFixture(t);
  f.dependencies.windowsCensusMs = 5000;
  f.dependencies.ready = () => f.child.emit('exit', 0);
  const run = f.dependencies.run;
  let queries = 0;
  f.dependencies.run = (file, args, options) => {
    if (path.win32.basename(file) !== 'powershell.exe') return run(file, args, options);
    queries++;
    const cim = `
function Get-CimInstance($ClassName, $Filter, $Property) {
  if ($Filter -ne $env:CDP_KIT_IMAGES) { throw 'Expected a browser-only query' }
  [pscustomobject]@{ ProcessId = 900; CommandLine = $null }
  if ($env:TEST_EXITED -eq 'true') {
    [pscustomobject]@{ ProcessId = ${f.child.pid}; CommandLine = '"--user-data-dir=another profile"' }
  }
}
`;
    return promisify(execFile)(file, [...args.slice(0, -1), cim + args.at(-1)], {
      ...options, env: { ...options.env, TEST_EXITED: String(f.state.spawned) }, windowsHide: true,
    });
  };
  await runHost(f.config, f.dependencies);
  assert.equal(queries, 2);
  assert.deepEqual(f.state.stops, []);
  assert.deepEqual(f.state.kills, []);
  await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
});

test('Windows reports the native exit code and diagnostic, then stops its actual child through Node', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const f = await windowsFixture(t);
  f.config.chromePath = process.execPath;
  f.dependencies.graceMs = 3000;
  f.dependencies.windowsCensusMs = 10000;
  let owned, exited, fallback = 0;
  f.dependencies.spawnBrowser = () => {
    owned = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', '--', `--user-data-dir=${f.config.profile}`],
      { detached: true, stdio: 'ignore', windowsHide: true });
    exited = once(owned, 'exit');
    const kill = owned.kill.bind(owned);
    owned.kill = () => { fallback++; return kill(); };
    f.state.spawned = true;
    f.child.pid = owned.pid;
    return owned;
  };
  t.after(async () => {
    if (owned && owned.exitCode === null && owned.signalCode === null) owned.kill();
    await exited;
  });
  const run = f.dependencies.run;
  f.dependencies.run = (file, args, options) => {
    if (path.win32.basename(file) !== 'powershell.exe') return run(file, args, options);
    return promisify(execFile)(file, args, { ...options, windowsHide: true, timeout: 10000 });
  };
  f.dependencies.runSync = (file, args, options) => {
    assert.equal(file, path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'));
    // where.exe rejects /PID with a native diagnostic and leaves the test child alive for the fallback.
    return spawnSync(path.join(path.dirname(file), 'where.exe'), args, options);
  };
  await assert.rejects(runHost(f.config, f.dependencies), /taskkill\.exe exited with code 2: [^\r\n]*\/PID/);
  assert.equal(fallback, 1);
  await exited;
  assert.equal(f.state.serve.TCP[f.config.tailnetPort], undefined);
  await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
});

test('Windows stops the real child tree when PowerShell cannot issue the close request', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const f = await windowsFixture(t);
  f.config.chromePath = process.execPath;
  f.dependencies.graceMs = 3000;
  f.dependencies.windowsCensusMs = 10000;
  delete f.dependencies.runSync;
  let root, exited, peer;
  const server = net.createServer((connection) => {
    peer = connection;
    connection.on('error', (error) => assert.equal(error.code, 'ECONNRESET'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const connected = once(server, 'connection', { signal: AbortSignal.timeout(10000) });
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    peer?.destroy(); // The test grandchild exits on disconnect even if host cleanup failed.
    if (root && root.exitCode === null && root.signalCode === null) root.kill();
    await exited;
    await closed;
  });
  f.dependencies.spawnBrowser = () => {
    const worker = `require('node:net').connect(${server.address().port}, '127.0.0.1')`;
    const program = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], {detached:true,stdio:'ignore',windowsHide:true})`;
    root = spawn(process.execPath, ['-e', program, '--', `--user-data-dir=${f.config.profile}`],
      { detached: true, stdio: 'ignore', windowsHide: true });
    exited = once(root, 'exit');
    f.state.spawned = true;
    f.child.pid = root.pid;
    return root;
  };
  f.dependencies.ready = async () => { await connected; f.controller.abort(); };
  const run = f.dependencies.run;
  f.dependencies.run = (file, args, options) => {
    if (path.win32.basename(file) !== 'powershell.exe') return run(file, args, options);
    if (args.at(-1).includes('CloseMainWindow')) throw new Error('PowerShell close unavailable');
    return promisify(execFile)(file, args, { windowsHide: true, ...options });
  };
  await assert.rejects(runHost(f.config, f.dependencies), /PowerShell close unavailable/);
  assert.equal(peer.destroyed, true);
  await exited;
  await assert.rejects(fs.stat(`${f.config.profile}.cdp-kit-lock`), { code: 'ENOENT' });
});
