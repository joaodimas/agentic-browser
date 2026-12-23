import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import { chromium } from 'playwright';
import { PersonalRuntime } from '../src/personal-runtime.mjs';
import { Runtime } from '../src/runtime.mjs';
import { BlockedRequests, permitsRequest, readableFrame } from '../src/page-resources.mjs';

const site = 'https://page.example', dependency = 'https://assets.example';
const task = (embeddedOrigins = []) => ({ profile: 'demo', origins: [site], lease: { embeddedOrigins } });

test('dependencies require both an approved parent and that exact page owner', () => {
  const page = { url: () => site + '/view' };
  const a = task([dependency]), b = task();
  for (const kind of ['frame', 'resource']) {
    assert.equal(permitsRequest(a, page, kind, dependency + '/asset'), true);
    assert.equal(permitsRequest(b, page, kind, dependency), false);
    assert.equal(permitsRequest(b, page, kind, site), true);
    for (const raw of [dependency + ':444', dependency + '.other.test', 'http://assets.example',
      'https://example:FAKE@assets.example/path', 'data:text/plain,test']) {
      assert.equal(permitsRequest(a, page, kind, raw), false);
    }
    for (const top of ['about:blank', dependency, 'https://unapproved.example'])
      assert.equal(permitsRequest(a, { url: () => top }, kind, dependency), false);
  }
  assert.equal(permitsRequest(a, page, 'navigation', dependency), false);
  assert.equal(permitsRequest(a, page, 'unknown', dependency), false);
  assert.equal(permitsRequest(undefined, page, 'navigation', dependency), false);
  assert.equal(permitsRequest(undefined, page, 'resource', dependency), false);
  assert.equal(permitsRequest({ origins: [site] }, page, 'frame', dependency), false);
  assert.equal(permitsRequest({ origins: [site] }, page, 'resource', dependency), true);
  const main = { url: page.url, parentFrame: () => null };
  const parent = { url: () => dependency, parentFrame: () => main };
  const inner = { url: page.url, parentFrame: () => parent };
  assert.equal(readableFrame(main, a, site), true);
  assert.equal(readableFrame(parent, a, dependency), false);
  assert.equal(readableFrame(inner, a, site), false);
});

test('blocked resource diagnostics are bounded, redacted, separate and page-local', () => {
  const blocked = new BlockedRequests(), page = {};
  for (let i = 0; i < 10; i++)
    blocked.record(page, 'resource', 'https://a' + i + '.example/PRIVATE?q=PRIVATE#PRIVATE');
  for (const raw of ['bad PRIVATE', 'http://x.example/PRIVATE', 'data:text/plain,PRIVATE', 'https://user:PRIVATE@a3.example/PRIVATE'])
    blocked.record(page, 'resource', raw);
  blocked.record(page, 'frame', 'https://a3.example/PRIVATE');
  const result = blocked.summary(page);
  assert.equal(result.blocked_resources.length, 8);
  assert.deepEqual(result.blocked_resources.slice(-2), [
    { kind: 'resource', origin: 'https://a3.example' }, { kind: 'frame', origin: 'https://a3.example' },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|user:/);
  assert.deepEqual(result.blocked_navigation_origins, []);
  assert.equal(blocked.summary({}).blocked_resources, undefined);
  result.blocked_resources[0].origin = 'mutated';
  assert.doesNotMatch(JSON.stringify(blocked.summary(page)), /mutated/);
  blocked.resetResources(page);
  assert.equal(blocked.summary(page).blocked_resources, undefined);
});

async function serve(t, handle) {
  const server = http.createServer(handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('Chrome renders an approved frame and script, never grants controls or follows disallowed redirects', async t => {
  const requests = [];
  const denied = await serve(t, (req, res) => { requests.push('denied' + req.url); res.end('not permitted'); });
  const assets = await serve(t, (req, res) => {
    requests.push('asset' + req.url);
    if (req.url === '/script') {
      res.setHeader('Content-Type', 'application/javascript');
      return res.end("document.querySelector('p').textContent = 'script ran'");
    }
    if (req.url === '/jump') { res.writeHead(302, { Location: denied + '/asset-hop' }); return res.end(); }
    res.setHeader('Content-Type', 'text/html');
    res.end('<button>UNREADABLE</button><script>parent.postMessage("frame ready", "*")</script>');
  });
  const origin = await serve(t, (req, res) => {
    if (req.url === '/jump') { res.writeHead(302, { Location: assets + '/top-hop' }); return res.end(); }
    if (req.url === '/frame-jump') { res.writeHead(302, { Location: denied + '/frame-hop' }); return res.end(); }
    res.setHeader('Content-Type', 'text/html');
    res.end('<p>initial</p><div>waiting</div><script>onmessage=event=>document.querySelector("div").textContent=event.data</script>'
      + '<script src="' + assets + '/script"></script><iframe src="' + assets + '/frame"></iframe>'
      + '<img src="' + assets + '/jump"><img src="' + denied + '/image"><script src="' + denied + '/script"></script>'
      + '<iframe src="' + denied + '/frame"></iframe><iframe src="/frame-jump"></iframe>'
      + '<a href="' + assets + '/direct">Direct</a>');
  });
  const browser = await chromium.launch({ headless: true,
    ...(fs.existsSync('/usr/bin/google-chrome-stable') ? { executablePath: '/usr/bin/google-chrome-stable' } : {}) });
  t.after(() => browser.close());
  const runtime = new Runtime();
  const profile = { ...task([assets]), origins: [origin], downloads: [] };
  const session = { context: await browser.newContext(), pages: new Map(), refs: new Map() };
  runtime.sessions.set(profile.profile, session);
  await runtime.watchContext(profile, session);
  const page = await session.context.newPage();
  const tab_id = [...session.pages.keys()][0];
  const call = (op, extra) => runtime.operation(op, { tab_id, ...extra }, profile);
  await call('navigate', { url: origin });
  await page.waitForLoadState('load', { timeout: 5000 });
  await page.getByText('frame ready').waitFor({ timeout: 3000 });
  const snapshot = await call('snapshot');
  assert.deepEqual(snapshot.loaded_embedded_origins, [assets]);
  assert.deepEqual(snapshot.visible_embedded_origins, [assets]);
  assert.equal(snapshot.frames.length, 1);
  assert.match(snapshot.frames[0].text, /script ran/);
  assert.doesNotMatch(JSON.stringify(snapshot), /UNREADABLE/);
  assert.deepEqual(snapshot.frames[0].controls.map(c => c.label), ['Direct']);
  for (const op of ['navigate', 'new_tab']) await assert.rejects(call(op, { url: assets }), { code: 'URL_BLOCKED' });
  for (const op of ['screenshot', 'click_at']) await assert.rejects(call(op), { code: 'SCOPED_CAPTURE' });
  const failed = page.waitForEvent('requestfailed', {
    predicate: request => request.url() === assets + '/direct', timeout: 5000,
  });
  await call('click', { ref: snapshot.frames[0].controls[0].ref });
  assert.match((await failed).failure().errorText, /BLOCKED_BY_CLIENT/);
  await assert.rejects(call('navigate', { url: origin + '/jump' }), { code: 'NAVIGATION_FAILED' });
  assert.deepEqual(requests.sort(), ['asset/frame', 'asset/jump', 'asset/script']);
});

test('two owners in one personal browser cannot borrow an embedded origin or read the other tab', async t => {
  const hits = [];
  const deny = await serve(t, (req, res) => { hits.push('unexpected ' + req.url); res.end('unapproved'); });
  const assets = (await serve(t, (req, res) => {
    hits.push(req.url);
    if (req.url === '/jump') { res.writeHead(302, { Location: deny + '/redirect' }); return res.end(); }
    res.setHeader('Content-Type', 'text/html');
    res.end('<button>UNREADABLE</button><img src="/jump"><img src="' + deny + '/nested">');
  })).replace('127.0.0.1', 'localhost'); // exercise a cross-site iframe
  const origin = await serve(t, (req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<p>Main page</p><iframe src="' + assets + req.url + '"></iframe>');
  });
  const browser = await chromium.launch({ headless: true,
    ...(fs.existsSync('/usr/bin/google-chrome-stable') ? { executablePath: '/usr/bin/google-chrome-stable' } : {}) });
  t.after(() => browser.close());
  const runtime = new PersonalRuntime();
  const context = await browser.newContext();
  const physical = { context, host: new EventEmitter() };
  runtime.sessions.set('personal', physical);
  const first = await context.newPage();
  await runtime.watchContext({}, physical);
  const create = (name, embedded, page) => {
    const record = { ...task(embedded), origins: [origin], profile: name, downloads: [] };
    const session = { context, record, pages: new Map(), refs: new Map() };
    runtime.sessions.set(name, session);
    runtime.adoptPage(record, session, page);
    return { record, tab_id: [...session.pages.keys()][0] };
  };
  const a = create('owner-a', [assets], first);
  let b;
  context.once('page', page => { b = create('owner-b', [], page); });
  const second = await context.newPage();
  const call = (owner, op, args) => runtime.operation(op, { tab_id: owner.tab_id, ...args }, owner.record);
  await Promise.all([call(a, 'navigate', { url: origin + '/a' }), call(b, 'navigate', { url: origin + '/b' })]);
  await Promise.all([first, second].map(page => page.waitForLoadState('load', { timeout: 5000 })));
  await assert.rejects(call(a, 'snapshot', { tab_id: b.tab_id }), { code: 'TAB_REQUIRED' });
  const allowed = await call(a, 'snapshot'), restricted = await call(b, 'snapshot');
  assert.deepEqual(allowed.loaded_embedded_origins, [assets]);
  assert.equal(restricted.loaded_embedded_origins, undefined);
  assert.doesNotMatch(JSON.stringify([allowed, restricted]), /UNREADABLE/);
  assert.deepEqual(hits.sort(), ['/a', '/jump']);
});

test('a scoped snapshot drops a child that navigates during the read and invalidates a stale top page', async () => {
  const session = { refs: new Map() }, profile = task([dependency]);
  const runtime = new Runtime();
  let url = site + '/page', childUrl = site + '/child';
  const main = { url: () => url, parentFrame: () => null,
    evaluate: async () => ({ text: 'approved', controls: [] }) };
  const child = { url: () => childUrl, parentFrame: () => main,
    evaluate: async () => {
      childUrl = dependency + '/private';
      return { text: 'PRIVATE', controls: [] };
    } };
  const page = { url: () => url, mainFrame: () => main, frames: () => [main, child] };
  const result = await runtime.snapshot(session, page, 'tab', profile);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  assert.equal(result.frames.length, 1);
  main.evaluate = async () => { url = site + '/other'; return { text: 'stale', controls: [] }; };
  await assert.rejects(runtime.snapshot(session, page, 'tab', profile), { code: 'STALE_SNAPSHOT' });
  assert.equal(session.refs.has('tab'), false);
});

test('scoped captures cancel downloads from dependency hosts before recording a filename', async () => {
  let cancelled = false;
  const fake = { url: () => dependency + '/file', cancel: async () => { cancelled = true; },
    suggestedFilename: () => assert.fail('Dependency filename was requested') };
  await new Runtime().captureDownload(task([dependency]), {}, fake);
  assert.equal(cancelled, true);
});
