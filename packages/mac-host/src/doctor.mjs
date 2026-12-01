import fs from 'node:fs/promises';
import { discover, probe } from '@agent-machome/cdp-kit';
import { labels, plistPath, services } from './config.mjs';
import { routesAtPort } from '@agent-machome/cdp-kit/serve';
import { isOwn, routeFor } from './expose.mjs';
import { isLoaded } from './launchd.mjs';
import { isLoopback, listeners, serveStatus, tailscaleStatus } from './system.mjs';

// Each check reports ok, warn, fail or skip. fail means the setup is unsafe or broken;
// warn means an optional piece is missing.
function result(id, status, detail) { return { id, status, detail }; }

function hasFunnel(serve) {
  let found = false;
  (function walk(object) {
    for (const [key, value] of Object.entries(object ?? {})) {
      if (key === 'AllowFunnel' && value && Object.values(value).some(Boolean)) found = true;
      else if (value && typeof value === 'object') walk(value);
    }
  })(serve);
  return found;
}

// True when any Serve route listens on, or forwards to, the VNC port.
function vncPublished(serve, vncPort) {
  if (routesAtPort(serve, vncPort).length) return true;
  return JSON.stringify(serve).includes(`:${vncPort}"`);
}

async function exists(file) { try { await fs.access(file); return true; } catch { return false; } }

async function loopbackCheck(id, port, run, { required, what }) {
  const bound = await listeners(port, run);
  if (!bound.length) return result(id, required ? 'fail' : 'warn', `${what}: nothing listens on port ${port}.`);
  const exposed = bound.filter((item) => !isLoopback(item.address));
  if (exposed.length) return result(id, 'fail', `${what}: port ${port} listens on ${exposed.map((item) => item.address).join(', ')}; it must be loopback only.`);
  return result(id, 'ok', `${what}: listening on loopback port ${port}.`);
}

export async function doctor(config, dependencies) {
  const { run, uid, platform = process.platform, fileExists = exists,
    discoverCdp = discover, probeCdp = probe } = dependencies;
  const checks = [];
  const add = (check) => { checks.push(check); return check; };
  if (platform !== 'darwin') {
    add(result('platform', 'fail', 'doctor runs on the Mac that hosts the browser.'));
    return summarize(checks);
  }
  add(result('platform', 'ok', 'macOS.'));

  let name, serve;
  try {
    const status = await tailscaleStatus(run);
    name = status.Self?.DNSName?.replace(/\.$/, '');
    add(status.BackendState === 'Running' && name
      ? result('tailscale', 'ok', `Tailscale running as ${name}.`)
      : result('tailscale', 'fail', `Tailscale state is ${status.BackendState ?? 'unknown'}; log in and enable MagicDNS.`));
  } catch (error) { add(result('tailscale', 'fail', `Cannot read Tailscale status: ${error.message}`)); }
  try {
    serve = await serveStatus(run);
    add(hasFunnel(serve) ? result('funnel', 'fail', 'Tailscale Funnel is enabled on some route; this exposes it to the internet. Turn that route off.')
      : result('funnel', 'ok', 'No Funnel routes.'));
  } catch (error) { add(result('funnel', 'fail', `Cannot read Serve status: ${error.message}`)); }

  for (const service of services) {
    const installed = await fileExists(plistPath(config, service));
    const loaded = installed && await isLoaded(service, { run, uid });
    add(result(`launchd:${service}`, !installed ? 'warn' : loaded ? 'ok' : 'fail',
      !installed ? `${labels[service]} not installed (mac-host install ${service}).`
        : loaded ? `${labels[service]} installed and loaded.` : `${labels[service]} plist exists but is not loaded.`));
  }

  const cdp = add(await loopbackCheck('cdp:local', config.cdpPort, run, { required: true, what: 'Agent Chrome CDP' }));
  if (cdp.status === 'ok') {
    try {
      const found = await discoverCdp(`http://127.0.0.1:${config.cdpPort}`, { timeoutMs: 3000 });
      add(result('cdp:discover', 'ok', `CDP discovery works (${found.browser ?? 'Chrome'}).`));
    } catch (error) { add(result('cdp:discover', 'fail', `CDP discovery failed: ${error.message}`)); }
  }

  if (serve) {
    const route = routeFor(config, 'chrome');
    if (!isOwn(serve, config, 'chrome')) add(result('cdp:tailnet', 'warn', `No mac-host CDP route on tailnet port ${route.public} (mac-host expose chrome).`));
    else if (!name || cdp.status !== 'ok') add(result('cdp:tailnet', 'skip', 'Route exists; probe skipped because Tailscale or local CDP is not ready.'));
    else {
      try {
        await probeCdp(`http://${name}:${route.public}`, { timeoutMs: 5000 });
        add(result('cdp:tailnet', 'ok', `Remote agents can use http://${name}:${route.public}.`));
      } catch (error) { add(result('cdp:tailnet', 'fail', `Route exists but the tailnet probe failed: ${error.message}`)); }
    }
  }

  const ssh = await listeners(22, run);
  add(ssh.length ? result('ssh', 'ok', 'Remote Login (SSH) is on.')
    : result('ssh', 'warn', 'Remote Login (SSH) is off: System Settings > General > Sharing > Remote Login.'));
  const vnc = await listeners(config.vncPort, run);
  add(vnc.length ? result('screen-sharing', 'ok', `Screen Sharing listens on port ${config.vncPort}.`)
    : result('screen-sharing', 'warn', 'Screen Sharing is off: System Settings > General > Sharing > Screen Sharing.'));
  if (serve && vncPublished(serve, config.vncPort)) {
    add(result('vnc:exposure', 'fail', `A Serve route publishes VNC port ${config.vncPort}. Remove it; reach the screen through noVNC or an SSH tunnel instead.`));
  } else if (vnc.some((item) => !isLoopback(item.address))) {
    // macOS Screen Sharing always binds every interface, so tailnet peers can reach it directly.
    add(result('vnc:exposure', 'warn', `Screen Sharing listens on ${vnc.find((item) => !isLoopback(item.address)).address}, so tailnet peers can reach VNC directly. Restrict port ${config.vncPort} with Tailscale grants or ACLs and never publish it with Serve.`));
  }
  const novnc = add(await loopbackCheck('novnc:local', config.novncPort, run, { required: false, what: 'noVNC' }));
  if (serve && novnc.status === 'ok') {
    const route = routeFor(config, 'novnc');
    add(isOwn(serve, config, 'novnc')
      ? result('novnc:tailnet', 'ok', `noVNC published inside the tailnet on HTTPS port ${route.public}.`)
      : result('novnc:tailnet', 'warn', `noVNC is not published on HTTPS port ${route.public} (mac-host expose novnc).`));
  }
  return summarize(checks);
}

function summarize(checks) {
  const counts = Object.fromEntries(['ok', 'warn', 'fail', 'skip'].map((status) => [status, checks.filter((check) => check.status === status).length]));
  return { ok: counts.fail === 0, counts, checks };
}

export function formatReport(report) {
  const icon = { ok: '✓', warn: '!', fail: '✗', skip: '-' };
  const lines = report.checks.map((check) => `${icon[check.status]} ${check.id.padEnd(16)} ${check.detail}`);
  lines.push('', `${report.counts.ok} ok, ${report.counts.warn} warning, ${report.counts.fail} failed, ${report.counts.skip} skipped.`);
  return lines.join('\n');
}
