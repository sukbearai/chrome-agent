#!/usr/bin/env node
// Stands in for the yobiru CLI in tests: appends its arguments to FAKE_YOBIRU_LOG.
import fs from 'node:fs';
fs.appendFileSync(process.env.FAKE_YOBIRU_LOG, JSON.stringify(process.argv.slice(2)) + '\n');
if (process.env.FAKE_YOBIRU_FAIL) { console.error('send failed'); process.exit(2); }
