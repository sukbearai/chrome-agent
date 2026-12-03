# Connect an Agent to the macOS or Windows browser host

## Prerequisites

The operator has started `cdp-kit host` on macOS or Windows and supplied its CDP endpoint. Your environment can connect to that host through Tailscale and allows remote browser control. A browser proxy restriction alone does not establish authorization to use another route.

Clone this public repository without GitHub authentication and install dependencies with `npm ci`. Source access does not grant browser access. The host's Tailscale policy still applies. The remote client runs on Node.js 22+ on Linux or macOS.

Use one Agent per browser instance. The kit does not enforce a single-client limit, allocate browser instances to Agents, or coordinate concurrent operations.

## Verify the connection

```bash
node bin/cdp-kit.mjs probe http://your-mac.example-tailnet.ts.net:9223
```

A successful result includes the browser version obtained from a real CDP command. A timeout means the connection has not been established. Check the host, tailnet connectivity, and access rules before interacting with the target application.

For a read-only discovery diagnostic:

```bash
curl --noproxy '*' -H 'Host: localhost' \
  http://your-mac.example-tailnet.ts.net:9223/json/version
```

The returned `webSocketDebuggerUrl` points to the host's loopback interface. Use this repository's discovery helper to rewrite it before connecting remotely. Do not copy it unchanged or cache it across Chrome restarts.

## Drive the application

The browser runs on the operator's macOS or Windows host. A target URL such as `http://localhost:3000` reaches port 3000 on that host. A LAN address only needs to be reachable from the host browser.

Use the Playwright example to open a new tab, check the title, optionally capture a screenshot, and disconnect. Import the same discovery helper for longer workflows. Both discovery and the WebSocket upgrade must send `Host: localhost`.

```js
import { chromium } from 'playwright';
import { discover } from '@agent-machome/cdp-kit';

const { webSocketDebuggerUrl } = await discover(process.env.CDP_ENDPOINT);
const browser = await chromium.connectOverCDP(webSocketDebuggerUrl, {
  headers: { Host: 'localhost' },
});
let page;
try {
  page = await browser.contexts()[0].newPage();
  await page.goto(process.env.TARGET_URL, { waitUntil: 'domcontentloaded' });
  console.log(await page.title());
} finally {
  try { if (page) await page.close(); }
  finally { await browser.close(); }
}
```

In Playwright, `browser.close()` on this CDP-attached connection disconnects the client. It is not a direct CDP `Browser.close` command. This distinction was exercised against the supported live browser in the verification record.

The CDP connection uses the existing browser context. The example must not create a separate temporary context that loses the operator's test login. Closing a client connection must leave the host's browser alive. Never call the CDP `Browser.close` method.

For each browser task, identify the expected outcome before acting. Distinguish reading pages from operations that create or alter business data. When sign-in is required, ask the operator to sign in to the dedicated Chrome window. Do not read their normal Chrome profile.

## Report results

Report the target application and pages checked, the observed outcome for each requested step, and any failed or skipped step. Keep screenshots and downloaded files outside Git. Do not report a successful `Browser.getVersion` or HTTP 200 as proof that a business workflow passed.

This kit provides transport and a browser client example. It does not install a Grok or Muse plugin, grant those products network access, or guarantee compatibility with every hosted bot runtime.
