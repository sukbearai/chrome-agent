import fs from 'node:fs/promises';
import path from 'node:path';
import { discover } from '@agent-machome/cdp-kit';
import { prepareProfile } from '@agent-machome/cdp-kit/profile';
import { chromeExecutable, labels, plistPath, requireService } from './config.mjs';
import { isLoopback, listeners } from './system.mjs';

const websockifyCandidates = ['/opt/homebrew/bin/websockify', '/usr/local/bin/websockify'];
const webCandidates = ['/opt/homebrew/opt/novnc/libexec', '/usr/local/opt/novnc/libexec',
  '/opt/homebrew/share/novnc', '/usr/local/share/novnc'];

function xml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function plistValue(value, indent) {
  const pad = '  '.repeat(indent);
  if (typeof value === 'boolean') return `${pad}<${value}/>`;
  if (typeof value === 'string') return `${pad}<string>${xml(value)}</string>`;
  if (Array.isArray(value)) return [`${pad}<array>`, ...value.map((item) => plistValue(item, indent + 1)), `${pad}</array>`].join('\n');
  return [`${pad}<dict>`, ...Object.entries(value).flatMap(([key, item]) =>
    [`${pad}  <key>${xml(key)}</key>`, plistValue(item, indent + 1)]), `${pad}</dict>`].join('\n');
}

export function renderPlist(definition) {
  return ['<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">', plistValue(definition, 0), '</plist>', ''].join('\n');
}

export function programArguments(config, service) {
  if (service === 'chrome') {
    return [chromeExecutable, `--user-data-dir=${config.profile}`, `--remote-debugging-port=${config.cdpPort}`,
      '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check', 'about:blank'];
  }
  if (!config.websockify || !config.web) throw new Error('noVNC needs resolved websockify and web paths.');
  return [config.websockify, '--web', config.web, `127.0.0.1:${config.novncPort}`, `127.0.0.1:${config.vncPort}`];
}

export function definition(config, service) {
  requireService(service);
  return {
    Label: labels[service],
    ProgramArguments: programArguments(config, service),
    RunAtLoad: true,
    // Restart after a crash, but stay stopped when the operator quits the app normally.
    KeepAlive: { SuccessfulExit: false },
    ProcessType: 'Interactive',
    StandardOutPath: path.join(config.logs, `${service}.log`),
    StandardErrorPath: path.join(config.logs, `${service}.log`),
  };
}

async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

async function firstExisting(candidates, check) {
  for (const candidate of candidates) if (await check(candidate)) return candidate;
  return undefined;
}

// Fills in websockify and the noVNC web root from Homebrew defaults when not given.
export async function resolveNovnc(config, { fileExists = exists } = {}) {
  const websockify = config.websockify ?? await firstExisting(websockifyCandidates, fileExists);
  const web = config.web ?? await firstExisting(webCandidates, (dir) => fileExists(path.join(dir, 'vnc.html')));
  if (!websockify) throw new Error('websockify not found. Install it (brew install websockify) or pass --websockify PATH.');
  if (!web) throw new Error('noVNC web files not found. Install them (brew install novnc) or pass --web DIR containing vnc.html.');
  if (!await fileExists(websockify)) throw new Error(`websockify not found at ${websockify}.`);
  if (!await fileExists(path.join(web, 'vnc.html'))) throw new Error(`${web} does not contain vnc.html.`);
  return { ...config, websockify, web };
}

function domain(uid) { return `gui/${uid}`; }

export async function isLoaded(service, { run, uid }) {
  try { await run('launchctl', ['print', `${domain(uid)}/${labels[service]}`]); return true; }
  catch { return false; }
}

async function waitForChrome(config, { run, sleep, startupMs }) {
  const deadline = Date.now() + startupMs;
  while (true) {
    const bound = await listeners(config.cdpPort, run);
    const exposed = bound.filter((item) => !isLoopback(item.address));
    if (exposed.length) throw new Error(`CDP port ${config.cdpPort} is listening on ${exposed[0].address}, not loopback only.`);
    if (bound.length) {
      try { return await discover(`http://127.0.0.1:${config.cdpPort}`, { timeoutMs: 1000 }); }
      catch { /* Chrome binds before discovery is ready. */ }
    }
    if (Date.now() >= deadline) throw new Error('Chrome did not expose CDP on loopback in time. See the log in ~/Library/Logs/agent-machome/.');
    await sleep(250);
  }
}

async function waitForListener(port, { run, sleep, startupMs }) {
  const deadline = Date.now() + startupMs;
  while (true) {
    const bound = await listeners(port, run);
    const exposed = bound.filter((item) => !isLoopback(item.address));
    if (exposed.length) throw new Error(`Port ${port} is listening on ${exposed[0].address}, not loopback only.`);
    if (bound.length) return;
    if (Date.now() >= deadline) throw new Error(`Nothing listened on 127.0.0.1:${port} in time. See the log in ~/Library/Logs/agent-machome/.`);
    await sleep(250);
  }
}

export async function install(config, service, dependencies) {
  requireService(service);
  const { run, uid, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), startupMs = 20000,
    fileExists = exists, prepare = prepareProfile } = dependencies;
  const file = plistPath(config, service);
  if (await fileExists(file)) throw new Error(`${file} already exists. Run "mac-host uninstall ${service}" first; existing agents are never overwritten.`);
  if (await isLoaded(service, { run, uid })) throw new Error(`${labels[service]} is already loaded in launchd. Unload it before installing.`);
  const port = service === 'chrome' ? config.cdpPort : config.novncPort;
  if ((await listeners(port, run)).length) throw new Error(`Port ${port} is already occupied; no existing process is adopted.`);
  let resolved = config;
  if (service === 'chrome') {
    await fs.mkdir(path.dirname(config.profile), { recursive: true, mode: 0o700 });
    await prepare(config.profile);
  } else resolved = await resolveNovnc(config, { fileExists });
  await fs.mkdir(config.launchAgents, { recursive: true });
  await fs.mkdir(config.logs, { recursive: true, mode: 0o700 });
  await fs.writeFile(file, renderPlist(definition(resolved, service)), { flag: 'wx', mode: 0o644 });
  let loaded = false;
  try {
    await run('launchctl', ['bootstrap', domain(uid), file]);
    loaded = true;
    const wait = { run, sleep, startupMs };
    const detail = service === 'chrome' ? await waitForChrome(resolved, wait) : await waitForListener(resolved.novncPort, wait);
    return { service, label: labels[service], plist: file, port, browser: detail?.browser };
  } catch (error) {
    if (loaded) { try { await run('launchctl', ['bootout', `${domain(uid)}/${labels[service]}`]); } catch { /* reported below */ } }
    await fs.rm(file, { force: true });
    throw new Error(`${error.message} The agent was unloaded and its plist removed.`);
  }
}

export async function uninstall(config, service, { run, uid, fileExists = exists }) {
  requireService(service);
  const file = plistPath(config, service);
  if (!await fileExists(file)) throw new Error(`${file} does not exist; nothing to uninstall.`);
  const content = await fs.readFile(file, 'utf8');
  if (!content.includes(`<string>${labels[service]}</string>`)) throw new Error(`${file} does not belong to mac-host; leaving it untouched.`);
  if (await isLoaded(service, { run, uid })) await run('launchctl', ['bootout', `${domain(uid)}/${labels[service]}`]);
  await fs.unlink(file);
  return { service, label: labels[service], removed: file };
}
