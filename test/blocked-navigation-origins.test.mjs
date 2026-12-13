import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import { chromium } from 'playwright';
import { Runtime } from '../src/runtime.mjs';

async function fixture() {
  const runtime = new Runtime();
  const profile = { profile: 'fixture', origins: ['https://allowed.example.test'], downloads: [] };
  const page = { url: () => profile.origins[0] + '/', frames: () => [main], mainFrame: () => main, on() {} };
  const main = { page: () => page, url: page.url, evaluate: async () => ({ text: 'Allowed page', controls: [], embedded_origins: [] }) };
  let handler;
  const session = { pages: new Map(), refs: new Map(), context: {
    route: async (_, callback) => { handler = callback; }, pages: () => [page], on() {},
  } };
  runtime.sessions.set(profile.profile, session);
  await runtime.watchContext(profile, session);
  async function request(url, frame = main, navigation = true) {
    const actions = [];
    await handler({ request: () => ({ url: () => url, frame: () => frame,
      isNavigationRequest: () => navigation }),
      abort: async reason => actions.push(['abort', reason]), continue: async () => actions.push(['continue']) });
    return actions;
  }
  return { runtime, profile, session, page, main, request };
}

test('blocked top-level navigation exposes HTTPS origin only and preserves strict abort', async () => {
  const f = await fixture();
  assert.deepEqual(await f.request('https://user:SYNTHETIC-PASSWORD@blocked.example.test/private/SYNTHETIC-PATH?code=SYNTHETIC-CODE#SYNTHETIC-FRAGMENT'), [['abort', 'blockedbyclient']]);
  const tabs = await f.runtime.operation('tabs', {}, f.profile);
  const snapshot = await f.runtime.snapshot(f.session, f.page, 'tab', f.profile);
  assert.deepEqual(tabs.tabs[0].blocked_navigation_origins, ['https://blocked.example.test']);
  assert.deepEqual(snapshot.blocked_navigation_origins, ['https://blocked.example.test']);
  for (const value of ['SYNTHETIC-PASSWORD', 'SYNTHETIC-PATH', 'SYNTHETIC-CODE', 'SYNTHETIC-FRAGMENT'])
    assert.equal(JSON.stringify({ tabs, snapshot }).includes(value), false);
  assert.deepEqual(f.profile.origins, ['https://allowed.example.test']);
  f.runtime.shared = true;
  f.page.url = () => 'https://unapproved.example.test/';
  const denied = await f.runtime.operation('tabs', {}, f.profile);
  assert.equal(denied.tabs[0].url, '(origin not approved)');
  assert.deepEqual(denied.tabs[0].blocked_navigation_origins, ['https://blocked.example.test']);
});

test('blocked origin diagnostics exclude subframes, non-HTTPS routes and non-navigation requests', async () => {
  const f = await fixture();
  const child = { page: () => f.page };
  assert.deepEqual(await f.request('https://iframe.example.test/secret', child), [['abort', 'blockedbyclient']]);
  assert.deepEqual(await f.request('http://blocked.example.test/secret'), [['abort', 'blockedbyclient']]);
  assert.deepEqual(await f.request('https://asset.example.test/image?secret=HIDDEN', f.main, false), [['continue']]);
  assert.deepEqual(await f.request('https://allowed.example.test/'), [['continue']]);
  assert.deepEqual((await f.runtime.operation('tabs', {}, f.profile)).tabs[0].blocked_navigation_origins, []);
  const brokenFrame = { page: () => { throw Error('Unavailable frame'); } };
  assert.deepEqual(await f.request('https://blocked.example.test/', brokenFrame), [['abort', 'blockedbyclient']]);
});

test('blocked origin history is unique, recent, bounded and isolated per page', async () => {
  const f = await fixture();
  for (let i = 0; i < 10; i++) await f.request(`https://blocked-${i}.example.test/private?secret=HIDDEN`);
  await f.request('https://blocked-3.example.test/other');
  const expected = [2, 4, 5, 6, 7, 8, 9, 3].map(i => `https://blocked-${i}.example.test`);
  assert.deepEqual((await f.runtime.operation('tabs', {}, f.profile)).tabs[0].blocked_navigation_origins, expected);
  const otherPage = { url: () => 'https://allowed.example.test/', on() {} };
  f.runtime.trackPage(f.profile, f.session, otherPage);
  const tabs = await f.runtime.operation('tabs', {}, f.profile);
  assert.deepEqual(tabs.tabs[1].blocked_navigation_origins, []);
  tabs.tabs[0].blocked_navigation_origins.push('https://mutated.example.test');
  assert.deepEqual((await f.runtime.operation('tabs', {}, f.profile)).tabs[0].blocked_navigation_origins, expected);
});

test('rendered cross-origin navigation remains blocked while tab metadata identifies its origin', async () => {
  let browser;
  const server = http.createServer((_, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<a href="https://blocked.example.test/private?code=SYNTHETIC-CODE#SYNTHETIC-FRAGMENT">Continue</a>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    browser = await chromium.launch({ headless: true,
      ...(fs.existsSync('/usr/bin/google-chrome-stable') ? { executablePath: '/usr/bin/google-chrome-stable' } : {}) });
    const context = await browser.newContext();
    const origin = `http://127.0.0.1:${server.address().port}`;
    const profile = { profile: 'fixture', origins: [origin], downloads: [] };
    const runtime = new Runtime(), session = { context, pages: new Map(), refs: new Map() };
    runtime.sessions.set(profile.profile, session);
    await runtime.watchContext(profile, session);
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    const failed = page.waitForEvent('requestfailed', request => request.url().startsWith('https://blocked.example.test/'));
    await page.locator('a').click();
    assert.match((await failed).failure().errorText, /BLOCKED_BY_CLIENT/);
    const tabs = await runtime.operation('tabs', {}, profile);
    assert.deepEqual(tabs.tabs[0].blocked_navigation_origins, ['https://blocked.example.test']);
    assert.equal(JSON.stringify(tabs).includes('SYNTHETIC-CODE'), false);
    assert.equal(JSON.stringify(tabs).includes('SYNTHETIC-FRAGMENT'), false);
    assert.deepEqual(profile.origins, [origin]);
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
