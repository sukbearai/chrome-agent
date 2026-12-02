import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { acquireUploadLock } from './lock.mjs';
import { chooseRoute, runProcess, runSsh } from './process.mjs';
import { askpassEnv, quote, sshOptionArgs, withPath } from './ssh.mjs';

// Big files need more than the default 120 s; scale with size at a conservative 256 KiB/s.
export function transferTimeoutMs(bytes, base = 120000) {
  return base + Math.ceil(bytes / (256 * 1024)) * 1000;
}

// Exit code the remote upload script uses when the uploaded bytes do not match.
const mismatchCode = 86;

const remoteHash = (target) => `{ sha256sum ${target} 2>/dev/null || shasum -a 256 ${target}; } | cut -d' ' -f1`;

// Checks the temporary file's SHA-256 on the remote side and only then renames it over the
// target. On a mismatch the target is left untouched and the script exits with mismatchCode.
function verifyAndReplace(temporary, remote, expected, { removeOnMismatch }) {
  const t = quote(temporary);
  return `actual=$(${remoteHash(t)}); if [ "$actual" != ${quote(expected)} ]; then ${removeOnMismatch ? `rm -f ${t}; ` : ''}`
    + `echo "agent-ssh: checksum mismatch, remote $actual" >&2; exit ${mismatchCode}; fi; `
    + `chmod 600 ${t}; mv -f ${t} ${quote(remote)}; echo "$actual"`;
}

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

function mismatch(remote, expected, stderr) {
  const actual = /remote (\S*)/.exec(stderr)?.[1];
  return new Error(`Upload checksum mismatch for ${remote}: local ${expected}, remote ${actual || '(none)'}. The existing file was not replaced.`);
}

// rsync's -e takes one string and splits it on spaces, honouring single and double quotes.
function rshWord(value) {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  return null;
}

// rsync is used only where nothing needs quoting: rsync versions differ in how they pass the
// remote path to the remote shell, so a path with spaces or quotes goes through the stream.
function rsyncUsable(options, remote) {
  if (options.rsync === false) return 'disabled';
  if (!/^[A-Za-z0-9_@%+=,./-]+$/.test(remote) || remote.startsWith('-')) return 'remote path needs quoting';
  if (options.target.includes(':')) return 'IPv6 target';
  if ([options.ssh, ...sshOptionArgs(options, { channel: 'transfer' })].some((word) => rshWord(word) === null)) return 'ssh options need quoting';
  return null;
}

async function localRsync(options, env) {
  const result = await runProcess(options.rsync, ['--version'], { stdout: 'ignore', stderr: 'ignore', env, timeoutMs: 15000 }).catch(() => null);
  return result?.code === 0;
}

async function remoteRsync(options, env) {
  const stdout = collect();
  const result = await runSsh(options, withPath(options, 'command -v rsync >/dev/null 2>&1 && echo agent-ssh-rsync-yes || echo agent-ssh-rsync-no'),
    { stdout, stderr: 'ignore', env, timeoutMs: (options.connectTimeout + 30) * 1000, channel: 'transfer' });
  if (result.code !== 0) throw failure('Upload preflight', result, '');
  return stdout.text().includes('agent-ssh-rsync-yes');
}

// Picks rsync (resumable) when both ends have it, else the ssh stdin stream.
async function uploadMethod(options, remote, env) {
  const unusable = rsyncUsable(options, remote);
  if (unusable) return { method: 'stream', reason: unusable };
  if (!await localRsync(options, env)) return { method: 'stream', reason: 'no local rsync' };
  if (!await remoteRsync(options, env)) return { method: 'stream', reason: 'no remote rsync' };
  return { method: 'rsync' };
}

// rsync --partial into the fixed <remote>.part. If the link drops, the received part stays there
// and the next upload of the same file sends only what is missing. --ignore-times makes rsync
// compare content even if an old .part happens to match size and mtime. The real target is only
// replaced after the .part's SHA-256 matches.
async function uploadWithRsync(options, local, remote, expected, { timeoutMs, env }) {
  const part = `${remote}.part`;
  const rsh = [options.ssh, ...sshOptionArgs(options, { channel: 'transfer' })].map(rshWord).join(' ');
  const args = ['--partial', '--ignore-times', '-e', rsh, `--rsync-path=${withPath(options, 'rsync')}`,
    '--', path.resolve(local), `${options.target}:${part}`];
  const auth = await askpassEnv(options, env);
  const stderr = collect();
  try {
    const result = await runProcess(options.rsync, args, { stdout: 'ignore', stderr, env: auth.env, timeoutMs });
    if (result.code !== 0) {
      throw failure('Upload (rsync)', result, `${stderr.text().trim()} Any received part is kept in ${part}; run the same upload again to resume.`);
    }
  } finally { await auth.cleanup(); }
  const out = collect(), err = collect();
  const check = await runSsh(options, withPath(options, `set -e; ${verifyAndReplace(part, remote, expected, { removeOnMismatch: false })}`),
    { stdout: out, stderr: err, env, timeoutMs: 600000, channel: 'transfer' });
  if (check.code === mismatchCode) throw mismatch(remote, expected, err.text());
  if (check.code !== 0) throw failure('Upload verification', check, err.text());
  return out.text().trim().split('\n').pop();
}

// Streams the file through ssh stdin into a random temporary name, which is checked and only then
// renamed over the target. Any failure removes the temporary file and leaves the target untouched.
async function uploadWithStream(options, local, remote, expected, { timeoutMs, env }) {
  const partial = `${remote}.agent-ssh-${randomUUID().slice(0, 8)}.partial`;
  const command = `set -e; umask 077; cat > ${quote(partial)}; ${verifyAndReplace(partial, remote, expected, { removeOnMismatch: true })}`;
  const stdout = collect(), stderr = collect();
  let result;
  try {
    result = await runSsh(options, withPath(options, command), { stdin: createReadStream(local), stdout, stderr, env, timeoutMs, channel: 'transfer' });
  } catch (error) {
    result = { error };
  }
  if (result.code === 0) return stdout.text().trim().split('\n').pop();
  await runSsh(options, `rm -f ${quote(partial)}`, { stdout: 'ignore', stderr: 'ignore', env, timeoutMs: 30000, channel: 'transfer' }).catch(() => {});
  if (result.error) throw result.error;
  if (result.code === mismatchCode) throw mismatch(remote, expected, stderr.text());
  throw failure('Upload', result, stderr.text());
}

// Uploads local to remote. The target is replaced only by a file whose SHA-256 was checked on the
// remote side; on any failure the existing target is untouched. Uses rsync when both ends have it,
// so an interrupted upload resumes; otherwise streams over ssh stdin. Never appends.
export async function upload(options, local, remote, { timeoutMs, env = process.env } = {}) {
  const stat = await fs.stat(local);
  if (!stat.isFile()) throw new Error(`${local} is not a regular file.`);
  const routed = await chooseRoute(options, { env });
  const lock = await acquireUploadLock(routed, remote, { env });
  try {
    const expected = await sha256(local);
    const { method, reason } = await uploadMethod(routed, remote, env);
    const run = method === 'rsync' ? uploadWithRsync : uploadWithStream;
    const actual = await run(routed, local, remote, expected, { timeoutMs: timeoutMs ?? transferTimeoutMs(stat.size), env });
    if (actual !== expected) throw new Error(`Upload checksum mismatch for ${remote}: local ${expected}, remote ${actual || '(none)'}.`);
    return { local, remote, bytes: stat.size, sha256: expected, method, ...(reason ? { fallbackReason: reason } : {}), route: routed.route };
  } finally {
    await lock.release();
  }
}

// Reads the file with cat into a local temporary name, verifies SHA-256, then renames it.
export async function download(options, remote, local, { timeoutMs = 600000, env = process.env } = {}) {
  const routed = await chooseRoute(options, { env });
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
    const result = await runSsh(routed, withPath(routed, `cat -- ${quote(remote)}`), { stdout: tee, stderr, env, timeoutMs, channel: 'transfer' });
    await written;
    if (result.code !== 0) throw failure('Download', result, stderr.text());
    const stdout = collect();
    const check = await runSsh(routed, withPath(routed, remoteHash(quote(remote))), { stdout, stderr, env, timeoutMs: 120000, channel: 'transfer' });
    const actual = hash.digest('hex');
    const expected = stdout.text().trim();
    if (check.code !== 0 || expected !== actual) throw new Error(`Download checksum mismatch for ${remote}: remote ${expected || '(none)'}, local ${actual}.`);
    await fs.rename(partial, local);
    return { remote, local, bytes, sha256: actual, route: routed.route };
  } catch (error) {
    tee.end();
    await written.catch(() => {});
    await fs.rm(partial, { force: true });
    throw error;
  }
}
