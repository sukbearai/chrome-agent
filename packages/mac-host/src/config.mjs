import os from 'node:os';
import path from 'node:path';

export const chromeExecutable = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const labels = { chrome: 'ai.agent-machome.chrome', novnc: 'ai.agent-machome.novnc' };
export const services = Object.keys(labels);

function port(value, name) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${name} must be an integer between 1 and 65535.`);
  return value;
}

function absolute(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error(`Invalid ${name}.`);
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) throw new Error(`${name} cannot be the filesystem root.`);
  return resolved;
}

// One resolved configuration shared by install, expose and doctor, so every command
// agrees on ports, paths and labels.
export function resolveConfig(options = {}, { home = os.homedir() } = {}) {
  const support = path.join(home, 'Library/Application Support/agent-machome');
  const config = {
    cdpPort: 9224, tailnetPort: 9223, novncPort: 6080, vncPort: 5900, httpsPort: 443,
    profile: path.join(support, 'chrome-resident'),
    websockify: undefined, web: undefined,
    ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)),
  };
  for (const key of ['cdpPort', 'tailnetPort', 'novncPort', 'vncPort', 'httpsPort']) port(config[key], key);
  for (const key of ['cdpPort', 'novncPort']) {
    if (config[key] < 1024) throw new Error(`${key} must be 1024 or higher.`);
  }
  if (config.cdpPort === config.tailnetPort) throw new Error('CDP and tailnet ports must differ.');
  if (config.novncPort === config.vncPort) throw new Error('noVNC and VNC ports must differ.');
  config.profile = absolute(config.profile, 'profile');
  if (config.websockify !== undefined) config.websockify = absolute(config.websockify, 'websockify path');
  if (config.web !== undefined) config.web = absolute(config.web, 'noVNC web directory');
  config.home = home;
  config.launchAgents = path.join(home, 'Library/LaunchAgents');
  config.logs = path.join(home, 'Library/Logs/agent-machome');
  return config;
}

export function plistPath(config, service) {
  return path.join(config.launchAgents, `${labels[service]}.plist`);
}

export function requireService(service) {
  if (!services.includes(service)) throw new Error(`Unknown service: ${service ?? '(none)'}. Use one of: ${services.join(', ')}.`);
  return service;
}
