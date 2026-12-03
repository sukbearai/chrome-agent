#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { runHost } from '../src/host.mjs';
import { discover, probe } from '../src/connect.mjs';

const help = `Usage:
  cdp-kit host [--cdp-port 9224] [--tailnet-port 9223] [--profile PATH] [--chrome-path FILE] [--url URL]
  cdp-kit probe http://HOST:9223
  cdp-kit endpoint http://HOST:9223

host runs in the foreground on macOS and Windows. Ctrl+C removes its matching
Serve route and stops its own Chrome. Choose a new, dedicated profile directory.
probe verifies Browser.getVersion; endpoint prints a rewritten browser WS URL.
All tailnet peers allowed by your Tailscale policy can control this browser.
No Funnel or access-policy changes are made.
`;

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') { console.log(help); return; }
  if (command === 'host') {
    const { values, positionals } = parseArgs({ args, options: {
      'cdp-port': { type: 'string' }, 'tailnet-port': { type: 'string' },
      'chrome-path': { type: 'string' },
      profile: { type: 'string' }, url: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    }, allowPositionals: true });
    if (values.help) { console.log(help); return; }
    if (positionals.length) throw new Error('host does not accept positional arguments.');
    const options = {};
    for (const [flag, key] of [['cdp-port', 'cdpPort'], ['tailnet-port', 'tailnetPort']]) {
      if (values[flag] !== undefined) {
        if (!/^\d+$/.test(values[flag])) throw new Error(`--${flag} must be an integer.`);
        options[key] = Number(values[flag]);
      }
    }
    for (const key of ['profile', 'url']) if (values[key] !== undefined) options[key] = values[key];
    if (values['chrome-path'] !== undefined) options.chromePath = values['chrome-path'];
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    try { await runHost(options, { signal: controller.signal }); }
    finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
    return;
  }
  if (command === 'probe' || command === 'endpoint') {
    if (args.length === 1 && ['--help', '-h'].includes(args[0])) { console.log(help); return; }
    if (args.length !== 1) throw new Error(`${command} requires exactly one HTTP(S) endpoint.`);
    if (command === 'endpoint') console.log((await discover(args[0])).webSocketDebuggerUrl);
    else console.log(JSON.stringify(await probe(args[0]), null, 2));
    return;
  }
  throw new Error(`Unknown command: ${command}. Use --help.`);
}

main().catch((error) => {
  if (error.name === 'AbortError') return;
  console.error(`cdp-kit: ${error.message}`);
  process.exitCode = 1;
});
