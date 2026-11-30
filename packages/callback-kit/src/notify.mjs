import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const MAX_MESSAGE = 8000;
export const kinds = ['notice', 'done', 'failed', 'stuck'];

// Chooses the transport from options or environment:
//   CALLBACK_WEBHOOK_URL (+ optional CALLBACK_WEBHOOK_TOKEN), or
//   CALLBACK_YOBIRU_DEST (+ optional CALLBACK_YOBIRU_BIN).
export function resolveNotifier(options = {}, env = process.env) {
  const webhook = options.webhook ?? env.CALLBACK_WEBHOOK_URL;
  const dest = options.dest ?? env.CALLBACK_YOBIRU_DEST;
  if (options.dryRun) return { type: 'stdout' };
  if (webhook && dest) throw new Error('Choose one transport: a webhook URL or a Yobiru destination, not both.');
  if (webhook) {
    let url;
    try { url = new URL(webhook); } catch { throw new Error('Webhook URL is invalid.'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Webhook must be http(s) without credentials in the URL; put a token in CALLBACK_WEBHOOK_TOKEN.');
    return { type: 'webhook', url: url.href, token: env.CALLBACK_WEBHOOK_TOKEN || undefined };
  }
  if (dest) {
    if (!/^[A-Za-z0-9._@:/-]+$/.test(dest) || dest.startsWith('-')) throw new Error('Yobiru destination looks invalid.');
    return { type: 'yobiru', dest, bin: options.yobiru ?? env.CALLBACK_YOBIRU_BIN ?? 'yobiru' };
  }
  throw new Error('No transport. Set CALLBACK_YOBIRU_DEST (e.g. <mac>/grok) or CALLBACK_WEBHOOK_URL, or pass --dry-run.');
}

export function formatMessage(kind, message, source = os.hostname()) {
  if (!kinds.includes(kind)) throw new Error(`kind must be one of ${kinds.join(', ')}.`);
  const text = String(message ?? '').trim();
  if (!text) throw new Error('Message is empty.');
  const prefix = kind === 'notice' ? '' : `[${kind}] `;
  const body = `${prefix}${text}`;
  return { kind, source, time: new Date().toISOString(),
    message: body.length > MAX_MESSAGE ? `${body.slice(0, MAX_MESSAGE)}\n[truncated]` : body };
}

export async function notify(notifier, kind, message, { run = execute, fetchImpl = fetch, log = console.log } = {}) {
  const payload = formatMessage(kind, message);
  if (notifier.type === 'stdout') { log(JSON.stringify(payload)); return payload; }
  if (notifier.type === 'yobiru') {
    // --wake now matters: without it Yobiru batches deliveries for about 80 seconds.
    // Yobiru's own --kind stays "notice"; the status is carried in the message prefix.
    await run(notifier.bin, ['send', notifier.dest, payload.message, '--kind', 'notice', '--wake', 'now'], { timeout: 30000 });
    return payload;
  }
  const headers = { 'content-type': 'application/json' };
  if (notifier.token) headers.authorization = `Bearer ${notifier.token}`;
  const response = await fetchImpl(notifier.url, { method: 'POST', headers, body: JSON.stringify(payload),
    redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}.`);
  return payload;
}
