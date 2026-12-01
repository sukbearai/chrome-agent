#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveOptions } from '@agent-machome/agent-ssh';
import { checkEgress, parseSocks } from '../src/socks.mjs';
import { supervise } from '../src/tunnel.mjs';
import { claimState, ensure, readState, stateDirectory, statePaths, stop, isSupervisor } from '../src/state.mjs';

const help = `Usage:
  egress up      --via user@vps [options]   Run the tunnel in the foreground and keep it healthy
  egress ensure  --via user@vps [options]   Start "up" in the background unless it already runs
  egress stop    [--socks ADDR]             Stop the background supervisor for that SOCKS port
  egress status  [--socks ADDR]             Show the supervisor and the current egress IP
  egress check   [--socks ADDR]             Print the egress IP seen through the tunnel

Options:
  --via user@vps        VPS to exit through (or EGRESS_VIA). SSH key authentication only.
  --socks 127.0.0.1:1080  Local SOCKS5 address (or EGRESS_SOCKS); loopback only
  --expect-ip IP        Treat any other egress IP as a failure (or EGRESS_EXPECT_IP)
  --check-url URL       Plain-text "what is my IP" URL (default https://api.ipify.org, or EGRESS_CHECK_URL)
  --interval 60         Seconds between health checks
  --identity PATH  --port N  --jump user@host  --state-dir DIR

Use the tunnel with, for example: curl --socks5-hostname 127.0.0.1:1080 https://example.com
or ALL_PROXY=socks5h://127.0.0.1:1080. Nothing system-wide is changed.
`;

const self = fileURLToPath(import.meta.url);

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    via: { type: 'string' }, socks: { type: 'string' }, 'expect-ip': { type: 'string' }, 'check-url': { type: 'string' },
    interval: { type: 'string' }, identity: { type: 'string' }, port: { type: 'string' }, jump: { type: 'string' },
    'state-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  const [action, ...extra] = positionals;
  if (!action || values.help) { console.log(help); return; }
  if (extra.length) throw new Error('Too many arguments. Use --help.');
  const env = process.env;
  const socks = parseSocks(values.socks ?? env.EGRESS_SOCKS ?? '127.0.0.1:1080');
  const check = { checkUrl: values['check-url'] ?? env.EGRESS_CHECK_URL ?? 'https://api.ipify.org', expectIp: values['expect-ip'] ?? env.EGRESS_EXPECT_IP };
  const paths = statePaths(values['state-dir'] ?? stateDirectory(env), socks);
  const health = () => checkEgress(socks, check);
  const print = (value) => console.log(JSON.stringify(value));

  if (action === 'check') { print(await health()); return; }
  if (action === 'stop') { print(await stop(paths)); return; }
  if (action === 'status') {
    const state = await readState(paths);
    const running = Boolean(state && await isSupervisor(state.pid));
    const result = { running, ...(running ? { pid: state.pid, via: state.via, since: state.started } : {}) };
    try { Object.assign(result, await health()); } catch (error) { result.unhealthy = error.message; }
    print(result);
    if (!running || result.unhealthy) process.exitCode = 1;
    return;
  }

  const via = values.via ?? env.EGRESS_VIA;
  if (!via) throw new Error(`${action} needs --via user@vps (or EGRESS_VIA).`);
  const interval = values.interval === undefined ? 60 : Number(values.interval);
  if (!Number.isFinite(interval) || interval < 1) throw new Error('--interval must be at least 1 second.');
  const sshPort = values.port === undefined ? undefined : Number(values.port);
  const options = resolveOptions({ target: via, jump: values.jump, identity: values.identity, port: sshPort, passwordEnv: undefined }, { ...env, AGENT_SSH_PASSWORD_ENV: undefined });

  if (action === 'ensure') {
    const upArgs = ['--via', via, '--socks', socks.address, '--check-url', check.checkUrl, '--interval', String(interval)];
    for (const [flag, value] of [['expect-ip', check.expectIp], ['identity', values.identity], ['port', values.port], ['jump', values.jump], ['state-dir', values['state-dir']]]) {
      if (value !== undefined) upArgs.push(`--${flag}`, value);
    }
    const result = await ensure({ paths, socks, upArgs, bin: self, health });
    print(result);
    if (result.status === 'starting') process.exitCode = 1;
    return;
  }
  if (action !== 'up') throw new Error(`Unknown command: ${action}. Use --help.`);

  const release = await claimState(paths, { pid: process.pid, via, socks: socks.address, started: new Date().toISOString() });
  const controller = new AbortController();
  process.on('SIGINT', () => controller.abort());
  process.on('SIGTERM', () => controller.abort());
  try {
    await supervise(options, socks, { check, checkEveryMs: interval * 1000, signal: controller.signal,
      log: (entry) => print({ time: new Date().toISOString(), ...entry }) });
  } finally { await release(); }
}

main().catch((error) => {
  console.error(`egress: ${error.message}`);
  process.exitCode = 1;
});
