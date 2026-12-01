import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { discover, parseEndpoint } from '@agent-machome/cdp-kit';

const { values } = parseArgs({ options: {
  endpoint: { type: 'string' }, url: { type: 'string', default: 'https://example.com' },
  screenshot: { type: 'string' }, help: { type: 'boolean', short: 'h' },
} });
if (values.help) {
  console.log('node examples/playwright.mjs --endpoint http://HOST:9223 [--url https://example.com] [--screenshot page.png]');
} else {
  if (!values.endpoint) throw new Error('--endpoint is required.');
  parseEndpoint(values.endpoint);
  const target = new URL(values.url);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('--url must be HTTP(S) without credentials.');
  const { webSocketDebuggerUrl } = await discover(values.endpoint);
  const browser = await chromium.connectOverCDP(webSocketDebuggerUrl, { headers: { Host: 'localhost' } });
  let page;
  try {
    const context = browser.contexts()[0];
    if (!context) throw new Error('The existing browser has no context.');
    page = await context.newPage();
    await page.goto(target.href, { waitUntil: 'domcontentloaded' });
    console.log(await page.title());
    if (values.screenshot) await page.screenshot({ path: values.screenshot, fullPage: true });
  } finally {
    try { if (page) await page.close(); }
    finally { await browser.close(); } // A CDP-attached Playwright Browser.close() disconnects this client.
  }
}
