import http from 'node:http';
import https from 'node:https';
import WebSocket from 'ws';

const MAX_RESPONSE = 1024 * 1024;

export function parseEndpoint(value) {
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#\\\s]+\/?$/i.test(value)) {
    throw new Error('Endpoint must be an HTTP(S) origin, with no path, query, fragment, or credentials.');
  }
  const url = new URL(value);
  if (url.username || url.password || !url.hostname) throw new Error('Endpoint credentials are not allowed.');
  return url;
}

function timeoutValue(timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be positive.');
  return timeoutMs;
}

function readVersion(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(new URL('/json/version', url), {
      headers: { Host: 'localhost' },
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        request.destroy(new Error(`CDP discovery returned HTTP ${response.statusCode}; redirects are not followed.`));
        return;
      }
      let size = 0;
      const chunks = [];
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE) request.destroy(new Error('CDP discovery response exceeds 1 MiB.'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new Error('CDP discovery returned invalid JSON.')); }
      });
    });
    const timer = setTimeout(() => request.destroy(new Error('CDP discovery timed out.')), timeoutMs);
    request.on('error', reject);
    request.on('close', () => clearTimeout(timer));
  });
}

export async function discover(endpoint, { timeoutMs = 5000 } = {}) {
  const url = parseEndpoint(endpoint);
  const version = await readVersion(url, timeoutValue(timeoutMs));
  if (!version || typeof version !== 'object' || typeof version.webSocketDebuggerUrl !== 'string') {
    throw new Error('CDP discovery is missing webSocketDebuggerUrl.');
  }
  let socketUrl;
  try { socketUrl = new URL(version.webSocketDebuggerUrl); }
  catch { throw new Error('CDP discovery returned an invalid WebSocket URL.'); }
  if (!['ws:', 'wss:'].includes(socketUrl.protocol) || socketUrl.username || socketUrl.password ||
      socketUrl.hash || !/^\/devtools\/browser\/[A-Za-z0-9_-]+$/.test(socketUrl.pathname)) {
    throw new Error('CDP discovery returned an invalid browser WebSocket path.');
  }
  socketUrl.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  socketUrl.hostname = url.hostname;
  socketUrl.port = url.port;
  return { endpoint: url.origin, webSocketDebuggerUrl: socketUrl.href, browser: version.Browser };
}

async function closeSocket(socket) {
  if (socket.readyState === WebSocket.CLOSED) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => socket.terminate(), 100);
    socket.once('close', () => { clearTimeout(timer); resolve(); });
    if (socket.readyState === WebSocket.OPEN) socket.close();
    else socket.terminate();
  });
}

export async function probe(endpoint, { timeoutMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutValue(timeoutMs);
  const discovered = await discover(endpoint, { timeoutMs });
  const remaining = Math.max(1, deadline - Date.now());
  const socket = new WebSocket(discovered.webSocketDebuggerUrl, {
    headers: { Host: 'localhost' }, handshakeTimeout: remaining, maxPayload: MAX_RESPONSE,
    followRedirects: false,
  });
  try {
    const version = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Browser.getVersion timed out.')), remaining);
      const finish = (fn, value) => { clearTimeout(timer); fn(value); };
      socket.on('error', (error) => finish(reject, error));
      socket.on('close', () => finish(reject, new Error('CDP WebSocket closed before Browser.getVersion replied.')));
      socket.on('open', () => socket.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' })));
      socket.on('message', (data) => {
        let reply;
        try { reply = JSON.parse(data.toString()); }
        catch { finish(reject, new Error('CDP WebSocket returned invalid JSON.')); return; }
        if (reply?.id !== 1) return;
        const result = reply.result;
        if (reply.error || !result || ['protocolVersion', 'product', 'revision', 'userAgent', 'jsVersion']
          .some((key) => typeof result[key] !== 'string')) {
          finish(reject, new Error('Browser.getVersion returned an invalid CDP reply.'));
        } else finish(resolve, result);
      });
    });
    return { ...discovered, version };
  } finally {
    await closeSocket(socket);
  }
}
