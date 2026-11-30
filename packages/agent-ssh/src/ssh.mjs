import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Directories a Homebrew or user install puts tools in; a non-login SSH shell on macOS misses them.
export const defaultRemotePath = ['/usr/local/bin', '/opt/homebrew/bin', '$HOME/.local/bin'];

export function quote(value) {
  if (typeof value !== 'string' || value.includes('\0')) throw new Error('Remote arguments must be strings without NUL.');
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function hostSpec(value, name) {
  if (typeof value !== 'string' || !/^([A-Za-z0-9._-]+@)?[A-Za-z0-9._:\[\]-]+$/.test(value) || value.startsWith('-')) {
    throw new Error(`${name} must look like user@host or host.`);
  }
  return value;
}

export function resolveOptions(options = {}, env = process.env) {
  const result = {
    target: options.target ?? env.AGENT_SSH_TARGET,
    jump: options.jump ?? env.AGENT_SSH_JUMP,
    port: options.port, identity: options.identity,
    passwordEnv: options.passwordEnv ?? env.AGENT_SSH_PASSWORD_ENV,
    ssh: options.ssh ?? env.AGENT_SSH_BIN ?? 'ssh',
    connectTimeout: options.connectTimeout ?? 15,
    remotePath: options.remotePath ?? defaultRemotePath,
  };
  if (!result.target) throw new Error('No target. Pass user@host or set AGENT_SSH_TARGET.');
  hostSpec(result.target, 'target');
  if (result.jump !== undefined) for (const hop of result.jump.split(',')) hostSpec(hop, 'jump');
  if (result.port !== undefined && (!Number.isInteger(result.port) || result.port < 1 || result.port > 65535)) throw new Error('port must be 1-65535.');
  if (result.passwordEnv !== undefined && !/^[A-Z_][A-Z0-9_]*$/.test(result.passwordEnv)) {
    throw new Error('password-env must be the NAME of an environment variable, such as MAC_SSH_PASSWORD, never the password itself.');
  }
  if (result.passwordEnv !== undefined && !env[result.passwordEnv]) throw new Error(`Environment variable ${result.passwordEnv} is empty or unset.`);
  if (!Number.isInteger(result.connectTimeout) || result.connectTimeout < 1) throw new Error('connectTimeout must be a positive integer.');
  return result;
}

export function sshArgs(options, remoteCommand) {
  const args = ['-o', `ConnectTimeout=${options.connectTimeout}`, '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4'];
  // Key auth must never fall back to an interactive prompt that would hang an unattended agent.
  args.push('-o', options.passwordEnv ? 'NumberOfPasswordPrompts=1' : 'BatchMode=yes');
  if (options.port) args.push('-p', String(options.port));
  if (options.identity) args.push('-i', options.identity, '-o', 'IdentitiesOnly=yes');
  if (options.jump) args.push('-J', options.jump);
  args.push('--', options.target, remoteCommand);
  return args;
}

export function withPath(options, command) {
  if (!options.remotePath.length) return command;
  return `export PATH=${options.remotePath.join(':')}:$PATH; ${command}`;
}

// The askpass helper prints the variable named by --password-env. It contains no secret,
// and lives in a private temp directory that is removed after the call.
export async function askpassEnv(options, env = process.env) {
  if (!options.passwordEnv) return { env: { ...env }, cleanup: async () => {} };
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-ssh-'));
  await fs.chmod(directory, 0o700);
  const script = path.join(directory, 'askpass.sh');
  await fs.writeFile(script, `#!/bin/sh\nprintf '%s\\n' "$${options.passwordEnv}"\n`, { mode: 0o700, flag: 'wx' });
  return {
    env: { ...env, SSH_ASKPASS: script, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: env.DISPLAY || ':0' },
    cleanup: () => fs.rm(directory, { recursive: true, force: true }),
  };
}
