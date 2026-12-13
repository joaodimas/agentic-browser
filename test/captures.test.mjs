import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { ScreenshotCaptures, CAPTURE_TTL_MS } from '../src/captures.mjs';
import { Runtime } from '../src/runtime.mjs';

const binding = { profile: 'fixture', lease: 'private-lease-binding', tab: 'tab-a' };
const captureData = { ...binding, url: 'https://example.com/private?value=not-returned',
  viewport: { width: 320, height: 240 }, geometry: {}, digest: 'not-returned' };

test('capture capabilities bind owner/tab, expire, consume before validation and never persist private context', () => {
  let now = 1_000;
  const captures = new ScreenshotCaptures({ now: () => now });
  let issued = captures.issue(captureData);
  assert.deepEqual(Object.keys(issued).sort(), ['capture_expires_at','capture_id','viewport']);
  assert.equal(JSON.stringify(issued).includes('private-lease-binding'), false);
  assert.equal(JSON.stringify(issued).includes('not-returned'), false);
  assert.throws(() => captures.take('unknown', binding), { code: 'STALE_CAPTURE' });
  assert.equal(captures.take(issued.capture_id, binding).url, captureData.url);
  assert.throws(() => captures.take(issued.capture_id, binding), { code: 'STALE_CAPTURE' });
  for (const changed of [{ lease: 'different-owner' }, { tab: 'tab-b' }, { profile: 'different-profile' }]) {
    issued = captures.issue(captureData);
    assert.throws(() => captures.take(issued.capture_id, { ...binding, ...changed }), { code: 'CAPTURE_MISMATCH' });
    assert.throws(() => captures.take(issued.capture_id, binding), { code: 'STALE_CAPTURE' });
  }
  issued = captures.issue(captureData); now += CAPTURE_TTL_MS;
  assert.throws(() => captures.take(issued.capture_id, binding), { code: 'CAPTURE_EXPIRED' });
  const previous = captures.issue(captureData); issued = captures.issue(captureData);
  assert.throws(() => captures.take(previous.capture_id, binding), { code: 'STALE_CAPTURE' });
  captures.invalidate(binding.profile);
  assert.throws(() => captures.take(issued.capture_id, binding), { code: 'STALE_CAPTURE' });
});

test('capture waits for exact stable masked bytes and refuses a changing page', async () => {
  const runtime = new Runtime(); let count = 0;
  runtime.maskedScreenshot = async () => Buffer.from(++count < 3 ? String(count) : 'stable');
  assert.equal((await runtime.stableMaskedScreenshot({}, {})).toString(), 'stable');
  runtime.maskedScreenshot = async () => Buffer.from(String(++count));
  await assert.rejects(runtime.stableMaskedScreenshot({}, {}), { code: 'CAPTURE_UNSTABLE' });
});

test('screenshot-bound point click works on a synthetic picker and refuses stale or unsafe targets', async () => {
  const savedTest = process.env.AGENTIC_BROWSER_TEST; process.env.AGENTIC_BROWSER_TEST = '1';
  const fixture = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/frame') return res.end('<button>Embedded action</button>');
    res.end(`<!doctype html><style>body{height:800px}#picker{position:fixed;left:80px;top:80px;width:24px;height:24px;background:blue;color:white}</style>
      <label>Search<input value="MASKED-SECRET"></label><div id="picker" onclick="document.getElementById('result').textContent='Author selected'">+</div>
      <p id="result">Not selected</p><iframe src="/frame" style="position:fixed;left:150px;top:150px;width:100px;height:60px"></iframe>`);
  });
  let browser;
  try {
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${fixture.address().port}`;
    browser = await chromium.launch({ headless: true,
      ...(fs.existsSync('/usr/bin/google-chrome-stable') ? { executablePath: '/usr/bin/google-chrome-stable' } : {}) });
    const context = await browser.newContext({ viewport: { width: 320, height: 240 }, deviceScaleFactor: 2 });
    const page = await context.newPage(); await page.goto(origin);
    const other = await context.newPage(); await other.goto(origin);
    const runtime = new Runtime(), tab = 'tab-a';
    const session = { pages: new Map([[tab, page], ['tab-b', other]]), refs: new Map() };
    const profile = { ...binding, origins: [origin], downloads: [], lease: { digest: binding.lease } };
    runtime.sessions.set(profile.profile, session);
    const operation = (op, args = {}) => runtime.operation(op, { tab_id: tab, ...args }, profile);
    const screenshot = () => operation('screenshot');
    const click = (capture, point = {}) => operation('click_at', { capture_id: capture.capture_id, x: 90, y: 90, ...point });
    let image = await screenshot();
    assert.deepEqual(image.viewport, { width: 320, height: 240 });
    const png = Buffer.from(image.base64, 'base64'); assert.equal(png.readUInt32BE(16), 320);
    await operation('snapshot'); // Read-only observation does not invalidate it.
    await click(image);
    assert.match(await page.locator('#result').innerText(), /Author selected/);
    await assert.rejects(click(image), { code: 'STALE_CAPTURE' });
    for (const point of [{ x: -1 }, { x: 320 }, { y: 240 }, { x: NaN }, { y: Infinity }]) {
      image = await screenshot(); await assert.rejects(click(image, point), { code: 'CAPTURE_BOUNDS' });
      await assert.rejects(click(image), { code: 'STALE_CAPTURE' });
    }
    image = await screenshot();
    await assert.rejects(operation('click_at', { tab_id: 'tab-b', capture_id: image.capture_id, x: 90, y: 90 }), { code: 'CAPTURE_MISMATCH' });
    image = await screenshot(); profile.lease.digest = 'different-owner';
    await assert.rejects(click(image), { code: 'CAPTURE_MISMATCH' }); profile.lease.digest = binding.lease;
    image = await screenshot(); profile.origins = [];
    await assert.rejects(click(image), { code: 'URL_BLOCKED' }); profile.origins = [origin];
    image = await screenshot(); await page.goto(origin + '/?changed=1');
    await assert.rejects(click(image), { code: 'STALE_CAPTURE' });
    image = await screenshot(); await page.setViewportSize({ width: 321, height: 240 });
    await assert.rejects(click(image), { code: 'STALE_CAPTURE' }); await page.setViewportSize({ width: 320, height: 240 });
    image = await screenshot(); await page.evaluate(() => { document.getElementById('result').textContent = 'External visible change'; });
    await assert.rejects(click(image), { code: 'STALE_CAPTURE' });
    image = await screenshot(); await page.evaluate(() => scrollTo(0, 100));
    await assert.rejects(click(image), { code: 'STALE_CAPTURE' }); await page.evaluate(() => scrollTo(0, 0));
    image = await screenshot(); await operation('scroll', { y: 0 });
    await assert.rejects(click(image), { code: 'STALE_CAPTURE' });
    image = await screenshot();
    await assert.rejects(click(image, { x: 180, y: 180 }), { code: 'CAPTURE_FRAME' });
    await page.evaluate(() => {
      const host = document.createElement('div'); host.style = 'position:fixed;left:150px;top:150px;width:100px;height:60px';
      host.attachShadow({ mode: 'open' }).innerHTML = '<iframe src="/frame" style="width:100px;height:60px;border:0"></iframe>';
      document.body.append(host);
    });
    await page.locator('div').last().locator('iframe').waitFor();
    image = await screenshot();
    await assert.rejects(click(image, { x: 180, y: 180 }), { code: 'CAPTURE_FRAME' });
    await page.evaluate(() => {
      const host = document.createElement('div'); host.style = 'position:fixed;left:150px;top:150px;width:100px;height:60px';
      host.attachShadow({ mode: 'closed' }).innerHTML = '<iframe src="/frame" style="width:100px;height:60px;border:0"></iframe>';
      document.body.append(host);
    });
    image = await screenshot();
    await assert.rejects(click(image, { x: 180, y: 180 }), { code: 'CAPTURE_FRAME' });
    image = await screenshot(); const now = runtime.captures.now; runtime.captures.now = () => Date.now() + CAPTURE_TTL_MS;
    await assert.rejects(click(image), { code: 'CAPTURE_EXPIRED' }); runtime.captures.now = now;
    process.env.AGENTIC_BROWSER_TEST = '0';
    await assert.rejects(screenshot(), { code: 'CAPTURE_ORIGIN' });
  } finally {
    if (savedTest === undefined) delete process.env.AGENTIC_BROWSER_TEST; else process.env.AGENTIC_BROWSER_TEST = savedTest;
    await browser?.close(); fixture.closeAllConnections(); await new Promise(resolve => fixture.close(resolve));
  }
});
