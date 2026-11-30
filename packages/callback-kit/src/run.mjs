import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { notify } from './notify.mjs';

const TAIL_CHARS = 1500;

function tailKeeper() {
  let tail = '';
  return { push(chunk) { tail = (tail + chunk.toString('utf8')).slice(-TAIL_CHARS); }, value: () => tail.trim() };
}

function duration(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

// Runs a shell command with output passed through, then reports done or failed with the
// exit code, duration and last lines of output.
export async function runAndNotify(notifier, command, { label = command, stdout = process.stdout, stderr = process.stderr, ...deps } = {}) {
  const started = Date.now();
  const tail = tailKeeper();
  const code = await new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', command], { stdio: ['inherit', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => { tail.push(chunk); stdout.write(chunk); });
    child.stderr.on('data', (chunk) => { tail.push(chunk); stderr.write(chunk); });
    child.on('error', reject);
    child.on('close', (status, signal) => resolve(status ?? (signal ? 128 : 1)));
  });
  const kind = code === 0 ? 'done' : 'failed';
  const output = tail.value();
  await notify(notifier, kind, `${label}: exit ${code} after ${duration(Date.now() - started)}${output ? `\n---\n${output}` : ''}`, deps);
  return code;
}

async function capture(command, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (error) => { clearTimeout(timer); resolve({ code: 127, output: error.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output: Buffer.concat(chunks).toString('utf8') }); });
  });
}

// Polls a status command. Notifies once when its output matches `stuck` (e.g. a 429),
// once when the output stops changing for `staleMs`, and finishes when it matches `until`.
// A condition notifies again only after it has cleared.
export async function watch(notifier, { check, label = check, intervalMs = 60000, staleMs = 15 * 60000,
  stuck, until, timeoutMs = 60000, maxPolls = Infinity, signal, sleep, now = Date.now, ...deps }) {
  const wait = sleep ?? ((ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  }));
  let lastHash, lastChange = now(), staleSent = false, stuckSent = false;
  for (let poll = 0; poll < maxPolls && !signal?.aborted; poll++) {
    if (poll) await wait(intervalMs);
    if (signal?.aborted) break;
    const { code, output } = await capture(check, timeoutMs);
    const excerpt = output.trim().slice(-1000);
    if (until && until.test(output)) {
      await notify(notifier, 'done', `${label}: finished\n---\n${excerpt}`, deps);
      return { result: 'done', polls: poll + 1 };
    }
    const matched = stuck?.test(output) ?? false;
    if (matched && !stuckSent) await notify(notifier, 'stuck', `${label}: output matches ${stuck}\n---\n${excerpt}`, deps);
    stuckSent = matched;
    const hash = createHash('sha256').update(`${code}\n${output}`).digest('hex');
    if (hash !== lastHash) { lastHash = hash; lastChange = now(); staleSent = false; }
    else if (!staleSent && now() - lastChange >= staleMs) {
      staleSent = true;
      await notify(notifier, 'stuck', `${label}: no change for ${Math.round((now() - lastChange) / 60000)} min\n---\n${excerpt}`, deps);
    }
  }
  return { result: signal?.aborted ? 'stopped' : 'max-polls' };
}
