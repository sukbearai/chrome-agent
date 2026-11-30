function portOf(key) {
  return /^\d+$/.test(key) ? Number(key) : Number(key.match(/:(\d+)$/)?.[1]);
}

export function routesAtPort(config, port) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid Tailscale Serve status JSON.');
  const routes = [];
  function walk(object, location) {
    for (const [key, value] of Object.entries(object)) {
      if (['TCP', 'Web', 'AllowFunnel'].includes(key)) {
        if (value !== null && (typeof value !== 'object' || Array.isArray(value))) throw new Error(`Invalid Serve ${key} map.`);
        for (const [address, rule] of Object.entries(value ?? {})) {
          if (portOf(address) === port) routes.push({ location: [...location, key, address].join('/'), rule });
        }
      } else if (value && typeof value === 'object') walk(value, [...location, key]);
    }
  }
  walk(config, []);
  return routes;
}

export function isOwnRoute(config, port, localPort) {
  const routes = routesAtPort(config, port);
  return routes.length === 1 && routes[0].location === `TCP/${port}` &&
    Object.keys(routes[0].rule ?? {}).length === 1 && routes[0].rule.TCPForward === `127.0.0.1:${localPort}`;
}

export function requireFreeRoute(config, port) {
  if (routesAtPort(config, port).length) {
    throw new Error(`Tailscale port ${port} already has unowned Serve/Funnel configuration. Choose another port or inspect it manually; existing mappings are never adopted.`);
  }
}
