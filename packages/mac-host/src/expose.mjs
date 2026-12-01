import { isOwnRoute, requireFreeRoute, routesAtPort } from '@agent-machome/cdp-kit/serve';
import { requireService } from './config.mjs';
import { isLoopback, listeners, serveStatus, tailscaleStatus } from './system.mjs';

// The HTTPS route `tailscale serve --https=PORT http://127.0.0.1:LOCAL` produces:
// TCP/PORT = { HTTPS: true } and Web/<host>:PORT = { Handlers: { "/": { Proxy } } }.
export function isOwnWebRoute(config, port, target) {
  const routes = routesAtPort(config, port);
  if (routes.length !== 2) return false;
  const tcp = routes.find((route) => route.location === `TCP/${port}`);
  const web = routes.find((route) => /^Web\/[^/]+$/.test(route.location));
  if (!tcp || !web) return false;
  if (Object.keys(tcp.rule ?? {}).length !== 1 || tcp.rule.HTTPS !== true) return false;
  const handlers = web.rule?.Handlers ?? {};
  return Object.keys(web.rule ?? {}).length === 1 && Object.keys(handlers).length === 1 &&
    Object.keys(handlers['/'] ?? {}).length === 1 && handlers['/']?.Proxy === target;
}

export function routeFor(config, service) {
  return service === 'chrome'
    ? { public: config.tailnetPort, local: config.cdpPort }
    : { public: config.httpsPort, local: config.novncPort, target: `http://127.0.0.1:${config.novncPort}` };
}

export function isOwn(serve, config, service) {
  const route = routeFor(config, service);
  return service === 'chrome' ? isOwnRoute(serve, route.public, route.local) : isOwnWebRoute(serve, route.public, route.target);
}

async function dnsName(run) {
  const status = await tailscaleStatus(run);
  const name = status.Self?.DNSName?.replace(/\.$/, '');
  if (status.BackendState !== 'Running' || !name || !/^[a-zA-Z0-9.-]+$/.test(name)) {
    throw new Error('Tailscale must be running with a valid Self.DNSName.');
  }
  return name;
}

function address(name, config, service) {
  return service === 'chrome' ? `http://${name}:${config.tailnetPort}`
    : `https://${name}${config.httpsPort === 443 ? '' : `:${config.httpsPort}`}/vnc.html`;
}

export async function expose(config, service, { run }) {
  requireService(service);
  const route = routeFor(config, service);
  const name = await dnsName(run);
  const before = await serveStatus(run);
  if (isOwn(before, config, service)) return { service, endpoint: address(name, config, service), changed: false };
  requireFreeRoute(before, route.public);
  const bound = await listeners(route.local, run);
  if (!bound.length) throw new Error(`Nothing listens on 127.0.0.1:${route.local}. Install or start ${service} first.`);
  if (bound.some((item) => !isLoopback(item.address))) throw new Error(`Port ${route.local} is not loopback only; refusing to publish it.`);
  const args = service === 'chrome'
    ? ['serve', '--bg', `--tcp=${route.public}`, `tcp://127.0.0.1:${route.local}`]
    : ['serve', '--bg', `--https=${route.public}`, route.target];
  await run('tailscale', args);
  if (!isOwn(await serveStatus(run), config, service)) {
    throw new Error(`Serve did not produce the expected route on port ${route.public}; inspect "tailscale serve status --json" manually.`);
  }
  return { service, endpoint: address(name, config, service), changed: true };
}

export async function unexpose(config, service, { run }) {
  requireService(service);
  const route = routeFor(config, service);
  const serve = await serveStatus(run);
  if (!routesAtPort(serve, route.public).length) return { service, changed: false };
  if (!isOwn(serve, config, service)) throw new Error(`Port ${route.public} has Serve configuration that mac-host did not create; leaving it untouched.`);
  const flag = service === 'chrome' ? `--tcp=${route.public}` : `--https=${route.public}`;
  await run('tailscale', ['serve', flag, 'off']);
  if (routesAtPort(await serveStatus(run), route.public).length) throw new Error(`Serve cleanup left configuration on port ${route.public}; inspect it manually.`);
  return { service, changed: true };
}
