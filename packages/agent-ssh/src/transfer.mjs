import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { runSsh } from './process.mjs';
import { quote, withPath } from './ssh.mjs';

// Big files need more than the default 120 s; scale with size at a conservative 256 KiB/s.
export function transferTimeoutMs(bytes, base = 120000) {
  return base + Math.ceil(bytes / (256 * 1024)) * 1000;
}

const remoteHash = (target) => `{ sha256sum ${target} 2>/dev/null || shasum -a 256 ${target}; } | cut -d' ' -f1`;

function collect() {
  const chunks = [];
  const stream = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
  stream.text = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function failure(action, result, stderr) {
  const reason = result.timedOut ? 'timed out (raise --timeout)' : `exited with ${result.code ?? result.signal}`;
  return new Error(`${action} ${reason}.${stderr ? ` ${stderr.trim()}` : ''}`);
}

// Streams the file through ssh stdin into a temporary name, renames it, then compares SHA-256.
export async function upload(options, local, remote, { timeoutMs } = {}) {
  const stat = await fs.stat(local);
  if (!stat.isFile()) throw new Error(`${local} is not a regular file.`);
  const partial = `${remote}.agent-ssh-${randomUUID().slice(0, 8)}.partial`;
  const command = `set -e; umask 077; cat > ${quote(partial)}; mv -f ${quote(partial)} ${quote(remote)}; ${remoteHash(quote(remote))}`;
  const stdout = collect(), stderr = collect();
  const result = await runSsh(options, withPath(options, command), {
    stdin: createReadStream(local), stdout, stderr, timeoutMs: timeoutMs ?? transferTimeoutMs(stat.size),
  });
  if (result.code !== 0) {
    if (result.timedOut) await runSsh(options, `rm -f ${quote(partial)}`, { stdout: 'ignore', stderr: 'ignore', timeoutMs: 30000 }).catch(() => {});
    throw failure('Upload', result, stderr.text());
  }
  const expected = await sha256(local);
  const actual = stdout.text().trim().split('\n').pop();
  if (actual !== expected) throw new Error(`Upload checksum mismatch for ${remote}: local ${expected}, remote ${actual || '(none)'}.`);
  return { local, remote, bytes: stat.size, sha256: expected };
}

// Reads the file with cat into a local temporary name, verifies SHA-256, then renames it.
export async function download(options, remote, local, { timeoutMs = 600000 } = {}) {
  const partial = path.join(path.dirname(path.resolve(local)), `.${path.basename(local)}.agent-ssh-${randomUUID().slice(0, 8)}.partial`);
  const hash = createHash('sha256');
  const tee = new PassThrough();
  let bytes = 0;
  tee.on('data', (chunk) => { hash.update(chunk); bytes += chunk.length; });
  const file = createWriteStream(partial, { flags: 'wx', mode: 0o600 });
  tee.pipe(file);
  const written = new Promise((resolve, reject) => { file.on('finish', resolve); file.on('error', reject); });
  const stderr = collect();
  try {
    const result = await runSsh(options, withPath(options, `cat -- ${quote(remote)}`), { stdout: tee, stderr, timeoutMs });
    await written;
    if (result.code !== 0) throw failure('Download', result, stderr.text());
    const stdout = collect();
    const check = await runSsh(options, withPath(options, remoteHash(quote(remote))), { stdout, stderr, timeoutMs: 120000 });
    const actual = hash.digest('hex');
    const expected = stdout.text().trim();
    if (check.code !== 0 || expected !== actual) throw new Error(`Download checksum mismatch for ${remote}: remote ${expected || '(none)'}, local ${actual}.`);
    await fs.rename(partial, local);
    return { remote, local, bytes, sha256: actual };
  } catch (error) {
    tee.end();
    await written.catch(() => {});
    await fs.rm(partial, { force: true });
    throw error;
  }
}
