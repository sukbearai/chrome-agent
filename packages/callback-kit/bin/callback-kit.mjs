#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { kinds, notify, resolveNotifier } from '../src/notify.mjs';
import { runAndNotify, watch } from '../src/run.mjs';

const help = `Usage:
  callback-kit notify [--kind notice|done|failed|stuck] <message>
  callback-kit run [--label NAME] -- <command>
      Run a shell command, then report done or failed with its exit code and last output.
  callback-kit watch --check '<status command>' [--stuck REGEX] [--until REGEX]
                     [--interval 60] [--stale 15] [--label NAME]
      Poll a status command. Notify when output matches --stuck (e.g. 429), when it has
      not changed for --stale minutes, and finish when it matches --until.

Transport (choose one):
  --dest <mac>/grok    or CALLBACK_YOBIRU_DEST   send with "yobiru send ... --kind notice --wake now"
                       CALLBACK_YOBIRU_BIN=<abs path to Yobiru's scripts/yobiru> (run with sh),
                       CALLBACK_YOBIRU_HOME=<data home> (optional)
  --webhook URL        or CALLBACK_WEBHOOK_URL   POST JSON; bearer token from CALLBACK_WEBHOOK_TOKEN
  --dry-run            print the JSON payload instead of sending

CALLBACK_SOURCE=<name> sets the sender name in messages (default: this machine's hostname).
`;

function regex(value, name) {
  if (value === undefined) return undefined;
  try { return new RegExp(value, 'i'); } catch { throw new Error(`--${name} is not a valid regular expression.`); }
}

function positive(value, name, fallback) {
  if (value === undefined) return fallback;
  if (!/^\d+(\.\d+)?$/.test(value) || Number(value) <= 0) throw new Error(`--${name} must be a positive number.`);
  return Number(value);
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    kind: { type: 'string' }, label: { type: 'string' }, dest: { type: 'string' }, webhook: { type: 'string' },
    'dry-run': { type: 'boolean' }, check: { type: 'string' }, stuck: { type: 'string' }, until: { type: 'string' },
    interval: { type: 'string' }, stale: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  const [action, ...rest] = positionals;
  if (!action || values.help) { console.log(help); return; }
  const notifier = resolveNotifier({ dest: values.dest, webhook: values.webhook, dryRun: values['dry-run'] });

  if (action === 'notify') {
    const kind = values.kind ?? 'notice';
    if (!kinds.includes(kind)) throw new Error(`--kind must be one of ${kinds.join(', ')}.`);
    await notify(notifier, kind, rest.join(' '));
  } else if (action === 'run') {
    const command = rest.join(' ');
    if (!command.trim()) throw new Error('run needs a command after --.');
    process.exitCode = await runAndNotify(notifier, command, { label: values.label });
  } else if (action === 'watch') {
    if (!values.check) throw new Error('watch needs --check.');
    const controller = new AbortController();
    process.on('SIGINT', () => controller.abort());
    process.on('SIGTERM', () => controller.abort());
    const result = await watch(notifier, { check: values.check, label: values.label,
      stuck: regex(values.stuck, 'stuck'), until: regex(values.until, 'until'), signal: controller.signal,
      intervalMs: positive(values.interval, 'interval', 60) * 1000, staleMs: positive(values.stale, 'stale', 15) * 60000 });
    console.error(`callback-kit: watch ${result.result}.`);
  } else throw new Error(`Unknown command: ${action}. Use --help.`);
}

main().catch((error) => {
  console.error(`callback-kit: ${error.message}`);
  process.exitCode = 1;
});
