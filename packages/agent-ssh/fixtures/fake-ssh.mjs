#!/usr/bin/env node
// Stands in for ssh in tests: records its arguments and runs the remote command locally with sh.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
const split = args.indexOf('--');
const [target, command] = args.slice(split + 1);
let password = null;
if (process.env.SSH_ASKPASS) {
  password = spawnSync(process.env.SSH_ASKPASS, { encoding: 'utf8' }).stdout.trim();
  if (process.env.FAKE_SSH_EXPECT && password !== process.env.FAKE_SSH_EXPECT) { console.error('Permission denied'); process.exit(255); }
}
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ args, target, password,
  askpassMode: process.env.SSH_ASKPASS ? (fs.statSync(process.env.SSH_ASKPASS).mode & 0o777) : null,
  askpassText: process.env.SSH_ASKPASS ? fs.readFileSync(process.env.SSH_ASKPASS, 'utf8') : null }) + '\n');
const result = spawnSync('sh', ['-c', command], { stdio: 'inherit' });
process.exit(result.status ?? 1);
