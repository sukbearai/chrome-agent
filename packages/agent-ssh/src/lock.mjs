import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

export function lockFile(options, remote, { env = process.env } = {}) {
  const key = createHash('sha256').update(JSON.stringify([options.target, options.port ?? null, remote])).digest('hex').slice(0, 32);
  return path.join(env.AGENT_SSH_LOCK_DIR || os.tmpdir(), `agent-ssh-lock-${key}.lock`);
}

// One local upload per (target, remote path) at a time, so two retries of the same upload cannot
// write the same temporary file at once. The lock file holds the owner's pid; a lock whose process
// is gone is stale and is taken over. A held lock fails at once instead of waiting.
export async function acquireUploadLock(options, remote, { env = process.env } = {}) {
  const file = lockFile(options, remote, { env });
  const owner = `${process.pid}\n`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Write the pid first and then hard-link it into place, so the lock never exists empty.
    const staged = `${file}.${randomUUID().slice(0, 8)}.tmp`;
    await fs.writeFile(staged, owner, { flag: 'wx', mode: 0o600 });
    try {
      await fs.link(staged, file);
      return {
        file,
        release: async () => {
          const current = await fs.readFile(file, 'utf8').catch(() => null);
          if (current === owner) await fs.rm(file, { force: true });
        },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number.parseInt(await fs.readFile(file, 'utf8').catch(() => ''), 10);
      if (alive(pid)) {
        throw new Error(`Another agent-ssh upload to ${options.target}:${remote} is running (pid ${pid}). Wait for it to finish, then retry.`);
      }
      await fs.rm(file, { force: true });
    } finally {
      await fs.rm(staged, { force: true });
    }
  }
  throw new Error(`Could not take the upload lock ${file}.`);
}
