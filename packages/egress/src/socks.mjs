import net from 'node:net';
import tls from 'node:tls';

export function parseSocks(value = '127.0.0.1:1080') {
  const match = /^(127\.0\.0\.1|localhost|\[::1\]):(\d+)$/.exec(value);
  if (!match) throw new Error('SOCKS address must be loopback, such as 127.0.0.1:1080; the tunnel is never exposed to other machines.');
  const port = Number(match[2]);
  if (port < 1024 || port > 65535) throw new Error('SOCKS port must be between 1024 and 65535.');
  return { host: match[1] === '[::1]' ? '::1' : match[1], port, address: value };
}

function readExactly(socket, size, deadline) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error('SOCKS handshake timed out.')), Math.max(1, deadline - Date.now()));
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= size) {
        // Detach and pause before pushing surplus bytes back; unshift on a flowing stream
        // would re-emit them to this same listener.
        finish(null, buffer.subarray(0, size));
        const rest = buffer.subarray(size);
        if (rest.length) socket.unshift(rest);
      }
    };
    const onEnd = () => finish(new Error('SOCKS server closed the connection.'));
    function finish(error, value) {
      clearTimeout(timer);
      socket.off('data', onData); socket.off('error', finish); socket.off('end', onEnd);
      socket.pause();
      if (error) reject(error); else resolve(value);
    }
    socket.on('data', onData); socket.once('error', finish); socket.once('end', onEnd);
    socket.resume();
  });
}

// Minimal SOCKS5 CONNECT (no authentication, remote DNS), enough for `ssh -D`.
export async function connectSocks(socks, host, port, { timeoutMs = 10000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const socket = net.connect({ host: socks.host, port: socks.port });
  socket.pause();
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Nothing answers on SOCKS ${socks.address}.`)), timeoutMs);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      socket.once('error', (error) => { clearTimeout(timer); reject(new Error(`Cannot reach SOCKS ${socks.address}: ${error.code ?? error.message}`)); });
    });
    socket.write(Buffer.from([5, 1, 0]));
    const method = await readExactly(socket, 2, deadline);
    if (method[0] !== 5 || method[1] !== 0) throw new Error('SOCKS server requires an unsupported authentication method.');
    const name = Buffer.from(host);
    if (name.length > 255) throw new Error('Host name too long for SOCKS.');
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
    const head = await readExactly(socket, 4, deadline);
    if (head[1] !== 0) throw new Error(`SOCKS CONNECT to ${host}:${port} failed with code ${head[1]}.`);
    const addressLength = head[3] === 1 ? 4 : head[3] === 4 ? 16 : (await readExactly(socket, 1, deadline))[0];
    await readExactly(socket, addressLength + 2, deadline);
    return socket;
  } catch (error) { socket.destroy(); throw error; }
}

// GET a small http(s) resource through SOCKS, e.g. an "what is my IP" endpoint.
export async function getViaSocks(socks, target, { timeoutMs = 15000 } = {}) {
  const url = new URL(target);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Check URL must be http(s).');
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  let socket = await connectSocks(socks, url.hostname, port, { timeoutMs });
  if (url.protocol === 'https:') {
    socket = await new Promise((resolve, reject) => {
      const secure = tls.connect({ socket, servername: url.hostname }, () => resolve(secure));
      secure.once('error', reject);
    });
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Egress check timed out.')); }, timeoutMs);
    socket.on('data', (chunk) => { size += chunk.length; if (size > 65536) socket.destroy(new Error('Check response too large.')); else chunks.push(chunk); });
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    socket.once('close', () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString('utf8');
      const split = text.indexOf('\r\n\r\n');
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1]);
      if (split < 0 || !status) { reject(new Error('Invalid HTTP response through the tunnel.')); return; }
      const headers = text.slice(0, split).toLowerCase();
      let body = text.slice(split + 4);
      if (/\r\ntransfer-encoding: *chunked/.test(headers)) body = body.replace(/^[0-9a-f]+\r\n/i, '').replace(/\r\n0\r\n\r\n$/, '');
      resolve({ status, body });
    });
    socket.resume();
    socket.write(`GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nUser-Agent: egress-check\r\nAccept: text/plain\r\nConnection: close\r\n\r\n`);
  });
}

export async function checkEgress(socks, { checkUrl = 'https://api.ipify.org', expectIp, timeoutMs } = {}) {
  const { status, body } = await getViaSocks(socks, checkUrl, { timeoutMs });
  if (status !== 200) throw new Error(`Check URL returned HTTP ${status}.`);
  const ip = body.trim();
  if (!net.isIP(ip)) throw new Error('Check URL did not return a plain IP address.');
  if (expectIp && ip !== expectIp) throw new Error(`Egress IP is ${ip}, expected ${expectIp}.`);
  return { ip };
}
