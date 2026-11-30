#!/usr/bin/env node
import os from 'node:os';
import { parseArgs } from 'node:util';
import { requireService, resolveConfig } from '../src/config.mjs';
import { definition, install, renderPlist, resolveNovnc, uninstall } from '../src/launchd.mjs';
import { expose, unexpose } from '../src/expose.mjs';
import { doctor, formatReport } from '../src/doctor.mjs';
import { command, requireMac } from '../src/system.mjs';

const help = `Usage:
  mac-host plan <chrome|novnc>        Print the launchd plist that install would write
  mac-host install <chrome|novnc>     Install and start a launchd agent (loopback only)
  mac-host uninstall <chrome|novnc>   Stop and remove that agent
  mac-host expose <chrome|novnc>      Publish it inside the tailnet with Tailscale Serve
  mac-host unexpose <chrome|novnc>    Remove only the route mac-host created
  mac-host doctor [--json]            Check tailnet, SSH, CDP, Screen Sharing and noVNC

Options:
  --cdp-port 9224  --tailnet-port 9223  --novnc-port 6080  --vnc-port 5900  --https-port 443
  --profile PATH   --websockify PATH    --web DIR (noVNC files with vnc.html)

Runs on macOS as the logged-in user. Never enables Funnel, never changes ACLs,
never runs "tailscale serve reset", and never adopts processes or routes it did not create.
`;

const portFlags = { 'cdp-port': 'cdpPort', 'tailnet-port': 'tailnetPort', 'novnc-port': 'novncPort', 'vnc-port': 'vncPort', 'https-port': 'httpsPort' };

function options(values) {
  const result = { profile: values.profile, websockify: values.websockify, web: values.web };
  for (const [flag, key] of Object.entries(portFlags)) {
    if (values[flag] === undefined) continue;
    if (!/^\d+$/.test(values[flag])) throw new Error(`--${flag} must be an integer.`);
    result[key] = Number(values[flag]);
  }
  return result;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    ...Object.fromEntries(Object.keys(portFlags).map((flag) => [flag, { type: 'string' }])),
    profile: { type: 'string' }, websockify: { type: 'string' }, web: { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  const [action, service, ...extra] = positionals;
  if (!action || values.help) { console.log(help); return; }
  if (extra.length) throw new Error('Too many arguments. Use --help.');
  const config = resolveConfig(options(values));
  const dependencies = { run: command, uid: os.userInfo().uid };
  const print = (value) => console.log(JSON.stringify(value, null, 2));

  if (action === 'doctor') {
    if (service) throw new Error('doctor takes no service argument.');
    const report = await doctor(config, dependencies);
    console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  requireService(service);
  if (action === 'plan') {
    const resolved = service === 'novnc' ? await resolveNovnc(config) : config;
    process.stdout.write(renderPlist(definition(resolved, service)));
    return;
  }
  requireMac(process.platform);
  if (action === 'install') print(await install(config, service, dependencies));
  else if (action === 'uninstall') print(await uninstall(config, service, dependencies));
  else if (action === 'expose') print(await expose(config, service, dependencies));
  else if (action === 'unexpose') print(await unexpose(config, service, dependencies));
  else throw new Error(`Unknown command: ${action}. Use --help.`);
}

main().catch((error) => {
  console.error(`mac-host: ${error.message}`);
  process.exitCode = 1;
});
