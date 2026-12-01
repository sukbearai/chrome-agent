import { chromium } from 'playwright-core';
import { discover, parseEndpoint } from '@agent-machome/cdp-kit';

export function checkUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('url must be an absolute http(s) URL or about:blank.'); }
  if ((url.href !== 'about:blank' && !['http:', 'https:'].includes(url.protocol)) || url.username || url.password) {
    throw new Error('url must be http(s) without credentials, or about:blank.');
  }
  return url.href;
}

// One client for the agent Chrome. It only touches tabs it opened itself and never closes
// the browser, other tabs or their data. Every (re)connection rediscovers the WebSocket URL.
export class BrowserSession {
  constructor(endpoint, { navigationTimeoutMs = 30000, connect = chromium.connectOverCDP.bind(chromium) } = {}) {
    parseEndpoint(endpoint);
    this.endpoint = endpoint;
    this.navigationTimeoutMs = navigationTimeoutMs;
    this.connect = connect;
    this.tabs = new Map();
    this.counter = 0;
  }

  async browser() {
    if (this.connected?.isConnected()) return this.connected;
    this.tabs.clear();
    const { webSocketDebuggerUrl } = await discover(this.endpoint);
    this.connected = await this.connect(webSocketDebuggerUrl, { headers: { Host: 'localhost' } });
    this.connected.on('disconnected', () => this.tabs.clear());
    return this.connected;
  }

  page(tab) {
    const page = this.tabs.get(tab);
    if (!page || page.isClosed()) {
      this.tabs.delete(tab);
      throw new Error(`Unknown tab ${tab}. Only tabs opened with browser_open in this session can be used; open a new one.`);
    }
    return page;
  }

  async describe(tab) {
    const page = this.page(tab);
    return { tab, url: page.url(), title: await page.title() };
  }

  async open(url) {
    const target = checkUrl(url);
    const browser = await this.browser();
    const context = browser.contexts()[0];
    if (!context) throw new Error('The agent Chrome has no default context.');
    const page = await context.newPage();
    const tab = `t${++this.counter}`;
    this.tabs.set(tab, page);
    page.on('close', () => this.tabs.delete(tab));
    page.setDefaultTimeout(this.navigationTimeoutMs);
    if (target !== 'about:blank') await page.goto(target, { waitUntil: 'domcontentloaded' });
    return this.describe(tab);
  }

  async navigate(tab, url) {
    await this.page(tab).goto(checkUrl(url), { waitUntil: 'domcontentloaded' });
    return this.describe(tab);
  }

  async snapshot(tab, maxChars = 20000) {
    const page = this.page(tab);
    const aria = await page.locator('body').ariaSnapshot();
    const truncated = aria.length > maxChars;
    return { ...await this.describe(tab), snapshot: truncated ? aria.slice(0, maxChars) : aria, truncated };
  }

  async click(tab, selector) {
    await this.page(tab).locator(selector).first().click();
    return this.describe(tab);
  }

  async type(tab, selector, text, submit = false) {
    const field = this.page(tab).locator(selector).first();
    await field.fill(text);
    if (submit) await field.press('Enter');
    return this.describe(tab);
  }

  async screenshot(tab, fullPage = false) {
    return this.page(tab).screenshot({ type: 'png', fullPage });
  }

  async close(tab) {
    const page = this.page(tab);
    await page.close();
    this.tabs.delete(tab);
    return { tab, closed: true };
  }

  list() {
    return [...this.tabs].filter(([, page]) => !page.isClosed()).map(([tab, page]) => ({ tab, url: page.url() }));
  }

  // Closes our tabs and disconnects. For a CDP-attached browser, close() only disconnects this client.
  async shutdown() {
    for (const page of this.tabs.values()) { try { if (!page.isClosed()) await page.close(); } catch { /* already gone */ } }
    this.tabs.clear();
    if (this.connected?.isConnected()) await this.connected.close();
  }
}
