#!/usr/bin/env node
// Stands in for `ssh -N -D host:port ... -- target` in tests: serves SOCKS5 (no auth) on the -D
// address and connects out directly. Appends one line per start to FAKE_SSH_LOG.
import fs from 'node:fs';
import net from 'node:net';
const args = process.argv.slice(2);
const bind = args[args.indexOf('-D') + 1];
const [, host, port] = /^\[?([^\]]+)\]?:(\d+)$/.exec(bind);
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ pid: process.pid, args }) + '\n');
const server = net.createServer((client) => {
  client.once('data', () => {
    client.write(Buffer.from([5, 0]));
    client.once('data', (request) => {
      const length = request[4];
      const target = request.subarray(5, 5 + length).toString();
      const targetPort = request.readUInt16BE(5 + length);
      const upstream = net.connect({ host: target, port: targetPort }, () => {
        client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        client.pipe(upstream); upstream.pipe(client);
      });
      upstream.on('error', () => { client.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])); });
      client.on('error', () => upstream.destroy());
    });
  });
});
server.listen(Number(port), host);
process.on('SIGTERM', () => process.exit(0));
