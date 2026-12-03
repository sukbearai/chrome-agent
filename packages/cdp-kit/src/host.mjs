import { execFile, spawn, spawnSync } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';
import { discover } from './connect.mjs';
import { acquireLock, assertWindowsProfile, prepareProfile, supportDirectory } from './profile.mjs';
import { isOwnRoute, requireFreeRoute, routesAtPort } from './serve.mjs';

const execute = promisify(execFile);
const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export function validateHostOptions(options) {
  const result = { cdpPort: 9224, tailnetPort: 9223,
    profile: path.join(supportDirectory, 'chrome'), url: 'about:blank', ...options };
  for (const key of ['cdpPort', 'tailnetPort']) {
    if (!Number.isInteger(result[key]) || result[key] < 1024 || result[key] > 65535) {
      throw new Error(`${key} must be an integer between 1024 and 65535.`);
    }
  }
  if (result.cdpPort === result.tailnetPort) throw new Error('CDP and tailnet ports must differ.');
  if (typeof result.profile !== 'string' || !result.profile.trim() || result.profile.includes('\0')) throw new Error('Invalid profile path.');
  result.profile = path.resolve(result.profile);
  if (result.profile === path.parse(result.profile).root) throw new Error('Profile cannot be the filesystem root.');
  let url;
  try { url = new URL(result.url); } catch { throw new Error('URL must be an absolute HTTP(S) URL or about:blank.'); }
  if ((url.href !== 'about:blank' && !['http:', 'https:'].includes(url.protocol)) || url.username || url.password) {
    throw new Error('URL must be HTTP(S) without credentials, or about:blank.');
  }
  result.url = url.href;
  return result;
}

async function findExecutable(candidates, missingMessage) {
  const tried = new Set();
  for (const file of candidates) {
    const key = file.toLowerCase();
    if (tried.has(key)) continue;
    tried.add(key);
    try { if ((await stat(file)).isFile()) return file; }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
  }
  throw new Error(missingMessage);
}

async function chromeExecutable(override, platform, env) {
  if (override !== undefined) {
    if (typeof override !== 'string' || !override.trim() || override.includes('\0')) throw new Error('--chrome-path requires a file path.');
    return findExecutable([path.resolve(override)], `--chrome-path must point to an existing file: ${override}`);
  }
  if (platform === 'darwin') return macChrome;
  const roots = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
  return findExecutable(roots.map((root) => path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    'Google Chrome was not found. Supply its executable with --chrome-path.');
}

async function windowsTailscale(env) {
  // A rooted path such as \bin still needs the current drive to resolve.
  const absolute = (dir) => dir && path.isAbsolute(dir) && path.parse(path.normalize(dir)).root !== '\\';
  const installs = [env.ProgramW6432, env.ProgramFiles].filter(absolute).map((dir) => path.join(dir, 'Tailscale'));
  // Compare resolved paths so a symlink or junction to the current directory is also skipped.
  const resolved = (dir) => realpath(dir).then((real) => real.toLowerCase(), () => path.resolve(dir).toLowerCase());
  const cwd = await resolved(process.cwd());
  const search = [];
  for (const dir of (env.PATH ?? env.Path ?? '').split(';').map((entry) => entry.replace(/^"(.*)"$/, '$1'))) {
    if (absolute(dir) && await resolved(dir) !== cwd) search.push(dir);
  }
  return findExecutable([...installs, ...search].map((dir) => path.join(dir, 'tailscale.exe')),
    'Install Tailscale or add its installation directory to PATH.');
}

async function command(file, args, options) {
  return execute(file, args, { timeout: 10000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, ...options });
}

async function listeners(port, platform, run, system32) {
  if (platform === 'win32') {
    // Windows netstat -p TCP omits IPv6. Inspect both families in one snapshot.
    const { stdout } = await run(path.win32.join(system32, 'netstat.exe'), ['-ano']);
    const found = [];
    for (const line of stdout.split('\n')) {
      const fields = line.trim().split(/\s+/);
      const [protocol, address, peer, state] = fields;
      if (protocol === 'TCP' && address?.endsWith(`:${port}`) &&
          (state === 'LISTENING' || peer === '0.0.0.0:0' || peer === '[::]:0')) {
        const last = fields.at(-1);
        const pid = fields.length >= 5 && /^\d+$/.test(last) ? Number(last) : null;
        found.push({ pid: Number.isSafeInteger(pid) ? pid : null, address });
      }
    }
    return found;
  }
  let stdout;
  try { ({ stdout } = await run('/usr/sbin/lsof', ['-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'])); }
  catch (error) { if (error.code === 1 && !error.stdout?.trim()) return []; throw error; }
  let pid;
  const found = [];
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    if (line.startsWith('n')) found.push({ pid, address: line.slice(1) });
  }
  return found;
}

function interrupted() { const error = new Error('Host interrupted.'); error.name = 'AbortError'; return error; }
function checkAbort(signal) { if (signal?.aborted) throw interrupted(); }

function wake(child, signal, milliseconds) {
  return new Promise((resolve) => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      child?.off('exit', finish); child?.off('error', finish);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    child?.once('exit', finish); child?.once('error', finish);
    signal?.addEventListener('abort', finish, { once: true });
    timer = setTimeout(finish, milliseconds);
    if (signal?.aborted) finish();
  });
}

function waitForExit(childDone, milliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    childDone.then(() => { clearTimeout(timer); resolve(); });
  });
}

async function terminate(childDone, exited, graceMs, stop) {
  if (exited()) return;
  await stop(false);
  await waitForExit(childDone, graceMs);
  if (!exited()) {
    await stop(true);
    await waitForExit(childDone, 1000);
  }
  if (!exited()) throw new Error('Owned Chrome did not exit; profile lock retained for manual inspection.');
}

function windowsQuery(file, profile, run, system32) {
  const image = path.basename(file).replaceAll("'", "\\'");
  const env = { ...process.env, CDP_KIT_PROFILE: profile, CDP_KIT_IMAGES: `Name = 'chrome.exe' OR Name = '${image}'` };
  const shell = path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return async (script, options) => {
    try {
      return await run(shell, ['-NoProfile', '-NonInteractive', '-Command', String.raw`
$ErrorActionPreference = 'Stop'
try {
$dir = [regex]::Escape($env:CDP_KIT_PROFILE) + '[\\/]*'
$forms = '"--user-data-dir=' + $dir + '"|--user-data-dir="' + $dir + '"'
if ($env:CDP_KIT_PROFILE -notmatch '\s') { $forms += '|--user-data-dir=' + $dir }
$arg = '(?:^|\s)(?:' + $forms + ')(?=\s|$)'
${script}
} catch {
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}`], { env, ...options });
    } catch (error) {
      if (error.killed && error.signal) throw new Error(`Windows PowerShell timed out after ${options?.timeout ?? 10000} ms.`, { cause: error });
      if (error.stderr?.trim()) throw new Error(error.stderr.trim(), { cause: error });
      throw error;
    }
  };
}

async function windowsProfileUsers(query, options) {
  // Assume a regular host can read its own Chrome children's command lines and an elevated host
  // can read all process command lines. Ignore browser rows with an inaccessible command line.
  const { stdout } = await query(`
$users = @(Get-CimInstance Win32_Process -Filter $env:CDP_KIT_IMAGES -Property ProcessId,CommandLine |
  Where-Object { $_.CommandLine -match $arg } | ForEach-Object { $_.ProcessId })
ConvertTo-Json -InputObject @{ profileUsers = $users; encoding = [Console]::OutputEncoding.WebName } -Compress`, options);
  const { profileUsers, encoding } = JSON.parse(stdout);
  if (!Array.isArray(profileUsers) || !profileUsers.every((pid) => Number.isSafeInteger(pid) && pid > 0)) {
    throw new Error('Invalid Windows profile user list.');
  }
  return { profileUsers, encoding };
}

function killWindowsTree(system32, pid, encoding, runSync) {
  // Before Node receives exit, its child handle pins the PID throughout the synchronous taskkill.
  const { status, error, stdout, stderr } = runSync(path.win32.join(system32, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
    { windowsHide: true, timeout: 3000 });
  if (!error && status === 0) return;
  const bytes = Buffer.concat([stdout, Buffer.from('\n'), stderr].filter(Boolean));
  let output;
  try { output = new TextDecoder(encoding).decode(bytes); }
  catch { output = bytes.every((b) => b < 128) ? bytes.toString('ascii') : `${encoding} (base64) ${bytes.toString('base64')}`; }
  const diagnostic = [error?.message, output.trim()].filter(Boolean).join('\n');
  const exit = status == null ? 'returned no exit code' : `exited with code ${status}`;
  throw new Error(`taskkill.exe ${exit}: ${diagnostic}`, { cause: error });
}

async function terminateWindows(child, childDone, exited, { graceMs, censusMs, query, profile, forceTree, errors }) {
  if (!child.pid) return; // spawn failed before a process was created.
  if (!exited()) {
    try {
      await query(`
$root = Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue
if (!$root) { return }
try {
  try { $null = $root.Handle } catch { if ($root.HasExited) { return }; throw }
  $child = Get-CimInstance Win32_Process -Filter 'ProcessId = ${child.pid} AND ParentProcessId = ${process.pid}'
  if ($root.HasExited) { return }
  if (!$child -or $child.CommandLine -notmatch $arg) { throw 'Could not verify the Chrome process for shutdown.' }
  $null = $root.CloseMainWindow()
} finally { $root.Dispose() }`);
      await waitForExit(childDone, graceMs);
    } catch (error) { errors.push(error); }
  }
  if (!exited()) {
    try { forceTree(); await waitForExit(childDone, graceMs); }
    catch (error) { errors.push(error); }
    try { if (!exited()) child.kill(); } catch (error) { errors.push(error); }
  }

  const deadline = Date.now() + censusMs;
  let profileUsers = [], queryError;
  do {
    const rootExited = exited();
    try {
      ({ profileUsers } = await windowsProfileUsers(query, { timeout: Math.max(1, Math.min(10000, deadline - Date.now())) }));
      queryError = undefined;
      if (rootExited && !profileUsers.length) return;
    } catch (error) { queryError = error; }
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
  } while (Date.now() < deadline);
  const reasons = [];
  if (!exited()) {
    child.unref();
    reasons.push(`Could not confirm exit of Chrome PID ${child.pid}. Verify its parent PID ${process.pid} and command line --user-data-dir="${profile}" before closing it. ` +
      `Inspect owner.json in "${profile}.cdp-kit-lock" and remove that lock only after the host and all profile users have exited.`);
  }
  if (profileUsers.length) reasons.push(`Browser PIDs still using the profile: ${profileUsers.join(', ')}.`);
  if (queryError) reasons.push(queryError.message);
  throw new Error(reasons.join(' ') || 'Could not verify an idle profile after Chrome exited.', { cause: queryError });
}

export async function runHost(options, dependencies = {}) {
  const config = validateHostOptions(options);
  const { platform = process.platform, env = process.env, signal, run = command, spawnBrowser = spawn,
    ready = (value) => console.log(JSON.stringify(value)), monitorMs = 2000,
    startupMs = 15000, graceMs = 3000, windowsCensusMs = 30000, lockRoot = path.join(supportDirectory, 'locks'),
    runSync = spawnSync,
  } = dependencies;
  if (platform !== 'darwin' && platform !== 'win32') throw new Error('The host command runs only on macOS and Windows. probe and endpoint also work on Linux.');
  checkAbort(signal);
  if (platform === 'win32' && !/^[a-z]:[\\/]/i.test(env.SystemRoot ?? '')) throw new Error('SystemRoot must be a drive-qualified absolute Windows directory.');
  const file = await chromeExecutable(config.chromePath, platform, env);
  if (platform === 'win32') await assertWindowsProfile(config.profile, env);
  const system32 = platform === 'win32' ? path.win32.join(env.SystemRoot, 'System32') : undefined;
  const tailscale = platform === 'win32' ? await windowsTailscale(env) : 'tailscale';
  const cdpListeners = () => listeners(config.cdpPort, platform, run, system32);
  const serveStatus = async () => JSON.parse((await run(tailscale, ['serve', 'status', '--json'])).stdout);
  requireFreeRoute(await serveStatus(), config.tailnetPort);
  if ((await cdpListeners()).length) throw new Error(`Local CDP port ${config.cdpPort} is already occupied; no existing browser will be reused.`);
  const status = JSON.parse((await run(tailscale, ['status', '--json'])).stdout);
  const dnsName = status.Self?.DNSName?.replace(/\.$/, '');
  if (status.BackendState !== 'Running' || !dnsName || !/^[a-zA-Z0-9.-]+$/.test(dnsName)) {
    throw new Error('Tailscale must be running with a valid Self.DNSName.');
  }
  let releaseProfile, releasePort, child, childDone, didExit = false, spawnError, query, encoding;
  let route = 'untouched';
  const errors = [];
  try {
    releasePort = await acquireLock(path.join(lockRoot, `serve-${config.tailnetPort}.lock`));
    releaseProfile = await acquireLock(`${config.profile}.cdp-kit-lock`);
    if (platform === 'win32') {
      query = windowsQuery(file, config.profile, run, system32);
      const census = await windowsProfileUsers(query);
      encoding = census.encoding;
      if (census.profileUsers.length) throw new Error(`Chrome profile is already in use: ${config.profile}. Close that browser before starting the host.`);
    }
    await prepareProfile(config.profile, { platform, env });
    checkAbort(signal);
    requireFreeRoute(await serveStatus(), config.tailnetPort);
    if ((await cdpListeners()).length) throw new Error(`Local CDP port ${config.cdpPort} became occupied.`);
    checkAbort(signal);
    child = spawnBrowser(file, [
      `--user-data-dir=${config.profile}`, `--remote-debugging-port=${config.cdpPort}`,
      '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check', config.url,
    ], { stdio: ['ignore', 'ignore', 'inherit'], detached: platform === 'win32' });
    childDone = new Promise((resolve) => {
      child.once('exit', () => { didExit = true; resolve(); });
      child.on('error', (error) => {
        spawnError = error;
        if (!child.pid) { didExit = true; resolve(); }
      });
    });
    const deadline = Date.now() + startupMs;
    while (true) {
      checkAbort(signal);
      if (spawnError || didExit) throw spawnError ?? new Error('Owned Chrome exited before CDP was ready.');
      const bound = await cdpListeners();
      if (bound.some((item) => item.pid !== child.pid || item.address !== `127.0.0.1:${config.cdpPort}`)) {
        throw new Error('CDP listener is not owned by the spawned Chrome on 127.0.0.1; refusing exposure.');
      }
      if (bound.length) {
        try { await discover(`http://127.0.0.1:${config.cdpPort}`, { timeoutMs: 500 }); break; }
        catch { /* Chrome can bind before its discovery endpoint is ready. */ }
      }
      if (Date.now() >= deadline) throw new Error('Chrome CDP startup timed out.');
      await wake(child, signal, 150);
    }
    checkAbort(signal);
    if (didExit) throw new Error('Owned Chrome exited before Serve setup.');
    requireFreeRoute(await serveStatus(), config.tailnetPort);
    const bound = await cdpListeners();
    if (!bound.length || bound.some((item) => item.pid !== child.pid || item.address !== `127.0.0.1:${config.cdpPort}`)) {
      throw new Error('CDP listener ownership or loopback binding changed before Serve setup.');
    }
    checkAbort(signal);
    if (platform === 'win32' && didExit) throw new Error('Owned Chrome exited before Serve setup.');
    route = 'attempted';
    await run(tailscale, ['serve', '--bg', `--tcp=${config.tailnetPort}`, `tcp://127.0.0.1:${config.cdpPort}`]);
    if (!isOwnRoute(await serveStatus(), config.tailnetPort, config.cdpPort)) throw new Error('Serve setup did not produce the expected dedicated TCP route.');
    route = 'active';
    checkAbort(signal);
    if (didExit) throw new Error('Owned Chrome exited during Serve setup.');
    await ready({ event: 'ready', endpoint: `http://${dnsName}:${config.tailnetPort}`,
      profile: config.profile, chromePid: child.pid, cdpPort: config.cdpPort, tailnetPort: config.tailnetPort });
    while (!didExit && !signal?.aborted) {
      await wake(child, signal, monitorMs);
      if (spawnError) throw spawnError;
      if (didExit || signal?.aborted) break;
      if (!isOwnRoute(await serveStatus(), config.tailnetPort, config.cdpPort)) {
        throw new Error('Serve route changed while running; stopping the owned Chrome and leaving foreign configuration untouched.');
      }
    }
  } catch (error) { errors.push(error); }
  finally {
    if (route !== 'untouched') {
      try {
        const current = await serveStatus();
        if (isOwnRoute(current, config.tailnetPort, config.cdpPort)) {
          await run(tailscale, ['serve', `--tcp=${config.tailnetPort}`, 'off']);
          if (routesAtPort(await serveStatus(), config.tailnetPort).length) throw new Error('Serve cleanup left configuration on the selected port; inspect it manually.');
        } else if (routesAtPort(current, config.tailnetPort).length) {
          throw new Error('Serve route ownership no longer matches; foreign configuration was left untouched.');
        }
      } catch (error) { errors.push(error); }
    }
    let profileIdle = !child;
    if (child && platform === 'win32') {
      try {
        await terminateWindows(child, childDone, () => didExit, { graceMs, censusMs: windowsCensusMs, query, profile: config.profile, errors,
          forceTree: () => killWindowsTree(system32, child.pid, encoding, runSync) });
        profileIdle = true;
      } catch (error) {
        errors.push(new Error(`Windows Chrome shutdown failed; profile lock retained: ${error.message}`, { cause: error }));
      }
    } else if (child) {
      try { await terminate(childDone, () => didExit, graceMs, (force) => child.kill(force ? 'SIGKILL' : 'SIGTERM')); }
      catch (error) { errors.push(error); }
      profileIdle = didExit;
    }
    if (releaseProfile && profileIdle) {
      try { await releaseProfile(); } catch (error) { errors.push(error); }
    }
    if (releasePort) {
      try { await releasePort(); } catch (error) { errors.push(error); }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map((error) => error.message).join('\n'));
}
