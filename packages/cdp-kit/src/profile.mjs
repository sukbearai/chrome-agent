import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

// Kept as "chrome-agent" after the repository was renamed, so existing profiles and locks stay valid.
export const supportDirectory = path.join(os.homedir(), 'Library/Application Support/chrome-agent');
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

export async function prepareProfile(directory) {
  const parent = await fs.realpath(path.dirname(directory));
  const canonical = path.join(parent, path.basename(directory));
  const normalChrome = path.join(os.homedir(), 'Library/Application Support/Google/Chrome').toLowerCase();
  const chromium = path.join(os.homedir(), 'Library/Application Support/Chromium').toLowerCase();
  if ([normalChrome, chromium].some((root) => canonical.toLowerCase() === root || canonical.toLowerCase().startsWith(root + path.sep))) {
    throw new Error('The normal Chrome/Chromium user-data directory cannot be used. Choose a new dedicated profile.');
  }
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
    if (marker.kit !== 'chrome-agent' || marker.version !== 1 || marker.path !== canonical) {
      throw new Error('Profile marker does not match this kit and directory. Use a new dedicated profile.');
    }
  }
  await fs.chmod(directory, 0o700);
}
