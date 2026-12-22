// The routes by which Claude reaches this server: one public address for each
// tunnel, all leading to the same server.

// Reads PUBLIC_URL: one address, or several separated by spaces.
export function routesFrom(value) {
  const urls = value.trim().split(/\s+/).map((address) => new URL(address));
  return urls.map((url) => ({ name: routeName(url.hostname), url, mcpUrl: new URL('/mcp', url) }));
}

// What the log and check-routes call a route.
function routeName(hostname) {
  if (hostname.endsWith('.ts.net')) return 'Tailscale';
  if (/\.ngrok(-free)?\.(app|dev|io|pizza)$/.test(hostname)) return 'ngrok';
  return hostname;
}

// The route a request came by, from the Host header the tunnel passes on. A
// request from this computer itself names none of them and gets the first.
export function routeOf(routes, hostHeader) {
  const { hostname } = new URL(`http://${hostHeader}`);
  return routes.find((route) => route.url.hostname === hostname) ?? routes[0];
}
