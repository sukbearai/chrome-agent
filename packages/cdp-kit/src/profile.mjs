import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

// Kept as "chrome-agent" after the repository was renamed, so existing profiles and locks stay valid.
const macSupport = path.join(os.homedir(), 'Library/Application Support');
const localAppData = (env) => env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
export const supportDirectory = path.join(process.platform === 'win32' ? localAppData(process.env) : macSupport, 'chrome-agent');
const markerName = '.chrome-agent.json';

export async function acquireLock(directory) {
  const token = randomUUID();
  await fs.mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
  try { await fs.mkdir(directory, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`Lock exists: ${directory}. Another host may be running. If it is stale, inspect owner.json and verify that its process and Chrome have stopped before manually removing this lock. No automatic takeover is performed.`);
  }
  try {
    await fs.writeFile(path.join(directory, 'owner.json'), JSON.stringify({ token, pid: process.pid,
      hostname: os.hostname(), started: new Date().toISOString() }) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await fs.rmdir(directory);
    throw error;
  }
  return async () => {
    const owner = JSON.parse(await fs.readFile(path.join(directory, 'owner.json'), 'utf8'));
    if (owner.token !== token) throw new Error(`Lock ownership changed; leaving ${directory} untouched.`);
    await fs.unlink(path.join(directory, 'owner.json'));
    await fs.rmdir(directory);
  };
}

function refuseNormalProfile(directory, roots) {
  const candidate = directory.toLowerCase();
  if (roots.some((root) => candidate === root.toLowerCase() || candidate.startsWith(root.toLowerCase() + path.sep))) {
    throw new Error('The normal Chrome/Chromium user-data directory cannot be used. Choose a new dedicated profile.');
  }
}

async function resolveExistingParent(directory) {
  try { return await fs.realpath(directory); }
  catch (error) {
    const parent = path.dirname(directory);
    if (error.code !== 'ENOENT' || parent === directory) throw error;
    return path.join(await resolveExistingParent(parent), path.basename(directory));
  }
}

export async function assertWindowsProfile(directory, env) {
  const local = localAppData(env);
  const roots = ['Chrome', 'Chrome Beta', 'Chrome Dev', 'Chrome SxS', 'Chrome for Testing']
    .map((channel) => path.join(local, 'Google', channel, 'User Data'));
  roots.push(path.join(local, 'Chromium', 'User Data'));
  refuseNormalProfile(directory, roots);
  // A junction can lead into a daily profile even when the requested subdirectory is new.
  const [resolved, ...normal] = await Promise.all([directory, ...roots].map(resolveExistingParent));
  refuseNormalProfile(resolved, normal);
}

export async function prepareProfile(directory, { platform = process.platform, env = process.env } = {}) {
  const parent = await fs.realpath(path.dirname(directory));
  const canonical = path.join(parent, path.basename(directory));
  if (platform === 'win32') await assertWindowsProfile(canonical, env);
  else refuseNormalProfile(canonical, [path.join(macSupport, 'Google', 'Chrome'), path.join(macSupport, 'Chromium')]);
  let stat;
  try { stat = await fs.lstat(directory); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (stat?.isSymbolicLink() || (stat && !stat.isDirectory())) throw new Error('Profile must be a real directory, not a symlink.');
  if (!stat) await fs.mkdir(directory, { mode: 0o700 });
  const entries = await fs.readdir(directory);
  if (entries.length === 0) {
    await fs.writeFile(path.join(directory, markerName), JSON.stringify({ kit: 'chrome-agent', version: 1, path: canonical }) + '\n',
      { flag: 'wx', mode: 0o600 });
  } else {
    let marker;
    try { marker = JSON.parse(await fs.readFile(path.join(directory, markerName), 'utf8')); }
    catch { throw new Error(`Refusing existing unmarked profile: ${directory}. Use a new empty directory; existing Chrome profiles are never adopted.`); }
    const samePath = platform === 'win32' && typeof marker.path === 'string' ?
      marker.path.toLowerCase() === canonical.toLowerCase() : marker.path === canonical;
    if (marker.kit !== 'chrome-agent' || marker.version !== 1 || !samePath) {
      throw new Error('Profile marker does not match this kit and directory. Use a new dedicated profile.');
    }
  }
  await fs.chmod(directory, 0o700);
}
