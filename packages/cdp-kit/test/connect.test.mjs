import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { discover, probe, parseEndpoint } from '../src/connect.mjs';

const cdpVersion = { protocolVersion: '1.3', product: 'Chrome/140.0', revision: '@abc', userAgent: 'Chrome', jsVersion: '14.0' };

async function fixture(t, { response, socketReply, hang = false } = {}) {
  const seen = [];
  const server = http.createServer((request, reply) => {
    seen.push({ url: request.url, host: request.headers.host });
    if (request.headers.host !== 'localhost') { reply.writeHead(403).end(); return; }
    if (hang) return;
    if (response) { response(reply); return; }
    reply.setHeader('content-type', 'application/json');
    reply.end(JSON.stringify({ Browser: 'Chrome/140.0', webSocketDebuggerUrl: 'ws://localhost:9224/devtools/browser/abc-123?token=one%20two&x=3' }));
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    seen.push({ url: request.url, host: request.headers.host });
    if (request.headers.host !== 'localhost') { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    sockets.handleUpgrade(request, socket, head, (client) => {
      client.on('error', () => {});
      client.on('message', (data) => {
        const message = JSON.parse(data.toString());
        seen.push(message);
        if (socketReply) socketReply(client, message);
        else client.send(JSON.stringify({ id: message.id, result: cdpVersion }));
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { endpoint: `http://127.0.0.1:${server.address().port}`, seen };
}

test('discovery and CDP probe use localhost Host while preserving caller authority and WS query', async (t) => {
  const { endpoint, seen } = await fixture(t);
  const result = await probe(endpoint);
  assert.equal(result.webSocketDebuggerUrl, endpoint.replace('http:', 'ws:') + '/devtools/browser/abc-123?token=one%20two&x=3');
  assert.deepEqual(result.version, cdpVersion);
  assert.deepEqual(seen[2], { id: 1, method: 'Browser.getVersion' });
  assert.ok(seen.filter((entry) => entry.host).every((entry) => entry.host === 'localhost'));
  const refused = await new Promise((resolve, reject) => http.get(endpoint + '/json/version', (response) => {
    response.resume(); resolve(response.statusCode);
  }).on('error', reject));
  assert.equal(refused, 403);
  await new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint.replace('http:', 'ws:'));
    socket.once('error', (error) => { assert.match(error.message, /403/); resolve(); });
    socket.once('open', () => { socket.terminate(); reject(new Error('Fixture accepted a missing localhost Host.')); });
  });
});

test('remote endpoints reject credentials, paths, query, fragments, and unsupported protocols', () => {
  for (const value of ['http://u:p@host', 'http://host/a', 'http://host/?x=1', 'http://host/#x', 'file:///x', 'http://host\\path', 'http://host/..', 'http://host//']) {
    assert.throws(() => parseEndpoint(value));
  }
  assert.equal(parseEndpoint('https://host/').origin, 'https://host');
});

test('discovery refuses redirects, invalid JSON, unsafe WS paths and oversized bodies', async (t) => {
  for (const response of [
    (reply) => reply.writeHead(302, { location: 'http://localhost/elsewhere' }).end(),
    (reply) => reply.end('oops'),
    (reply) => reply.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://localhost/devtools/page/abc' })),
    (reply) => reply.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://user:password@localhost/devtools/browser/abc' })),
    (reply) => reply.end('x'.repeat(1024 * 1024 + 1)),
  ]) {
    const { endpoint } = await fixture(t, { response });
    await assert.rejects(discover(endpoint));
  }
});

test('discovery has a deadline even if an HTTP server never replies', async (t) => {
  const { endpoint } = await fixture(t, { hang: true });
  await assert.rejects(discover(endpoint, { timeoutMs: 30 }), /timed out/);
});

test('probe rejects malformed CDP result and a CDP peer that never replies', async (t) => {
  const invalid = await fixture(t, { socketReply: (socket) => socket.send('{broken') });
  await assert.rejects(probe(invalid.endpoint), /invalid JSON/);
  const missing = await fixture(t, { socketReply: (socket, message) => socket.send(JSON.stringify({ id: message.id, result: { product: 'Chrome' } })) });
  await assert.rejects(probe(missing.endpoint), /invalid CDP reply/);
  const quiet = await fixture(t, { socketReply: () => {} });
  await assert.rejects(probe(quiet.endpoint, { timeoutMs: 50 }), /timed out/);
});
