import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright';
import { PublicDestinations, publicAddress } from '../src/public-address.mjs';
import { BlockedRequests, guardRedirects, permitsBrowserRequest, permitsRequest } from '../src/page-resources.mjs';
import { Registry } from '../src/registry.mjs';
import { Runtime } from '../src/runtime.mjs';
import { BrowserClient } from '../src/client.mjs';

const grant = { profile: 'public-task', client: 'demo', owner: 'job-one', origins: ['https://page.example'] };
const input = { ...grant, task: 'Read a public example', page_resources: 'public_https' };
const profile = () => ({ ...grant, downloads: [], lease: { pageResources: 'public_https', embeddedOrigins: [] } });

test('public destinations reject special networks, URL tricks, mixed DNS and interface addresses', async () => {
  const denied = ['0.0.0.0', '10.9.0.1', '100.64.0.1', '127.0.1.2', '169.254.169.254',
    '172.31.1.2', '192.0.2.1', '192.168.2.2', '198.18.0.1', '203.0.113.242',
    '224.0.0.1', '255.255.255.255', '::', '::1', 'fc00::1', 'fd12::1', 'fe80::2',
    '::ffff:127.0.0.1', '64:ff9b::c0a8:1', '2001:db8::1', '2002:c0a8:101::',
    '3fff::1', 'ff02::1', 'not-an-ip'];
  for (const address of denied) assert.equal(publicAddress(address), false, address);
  const ext = '93.184.216.34', v6 = '2606:4700:4700::1111';
  assert.ok(publicAddress(ext) && publicAddress(v6));
  let queries = 0;
  const policy = new PublicDestinations(async host => {
    queries++;
    if (host === 'fail.example') throw Error('resolver failure');
    if (host === 'empty.example') return [];
    return [{ address: ext }, { address: host === 'mixed.example' ? '::1' : v6 }];
  }, () => ({ local: [{address: '8.8.8.8'}] }));
  for (const url of ['http://image.example/', 'https://localhost./', 'https://foo.local/', 'https://host/',
    'https://0x7f000001/', 'https://2130706433/', 'https://127.1:9000/', 'https://0177.0.0.1/',
    'https://[::ffff:7f00:1]', 'https://[fe80::1]', 'https://8.8.8.8/', 'https://alice@host.example/',
    'file:///tmp/example', 'data:text/plain,x', 'wss://stream.example', 'invalid']) {
    assert.equal(await policy.allows(url), false, url);
  }
  assert.equal(queries, 0);
  for (const host of ['mixed', 'empty', 'fail']) assert.equal(await policy.allows('https://' + host + '.example'), false);
  assert.deepEqual(await Promise.all(['a','b'].map(file => policy.allows('https://cdn.example:8443/' + file))), [true, true]);
  assert.equal(queries, 4);
  assert.equal(await policy.allows('https://cdn.example/another'), true);
  assert.equal(queries, 5, 'a later hop gets a new lookup');
});

test('new mode requires an exact task grant and cannot transfer, widen or inherit a profile', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'render-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root,'state'), profileRoot = path.join(root,'profiles');
  const runtime = { has: () => true, start: async () => {}, stop: async () => {} };
  const options = { state, profileRoot, runtime };
  const forbidden = { code:'RESOURCE_AUTHORIZATION' };
  await assert.rejects(new Registry(options).acquire(input), forbidden);
  const registry = new Registry({ ...options, publicTask: grant });
  for (const change of [{ owner: 'job-two' }, { client:'other' }, { profile: 'personal' },
    { origins: [] }, { origins: ['https://another.example'] }, { embedded_origins: [] },
    { page_resources: undefined }, { page_resources: 'all' }])
    await assert.rejects(registry.acquire({ ...input, ...change }), forbidden);
  runtime.shared = true;
  await assert.rejects(registry.acquire(input), forbidden);
  runtime.shared = false;
  fs.mkdirSync(path.join(profileRoot,grant.profile));
  await assert.rejects(registry.acquire(input), { code:'FRESH_PROFILE_REQUIRED' });
  fs.rmdirSync(path.join(profileRoot,grant.profile));
  await assert.rejects(new Registry({ ...options, publicTask: { ...grant, origins:['https://127.1'] } })
    .acquire({ ...input, origins:['https://127.1'] }), forbidden);
  const privateGrant = { ...grant, origins: ['https://127.0.0.1'] };
  await assert.rejects(new Registry({ ...options, publicTask:privateGrant }).acquire({ ...input,...privateGrant }), {code:'INVALID_ORIGIN'});
  t.mock.method(PublicDestinations.prototype, 'check', async host => host === 'page.example');
  const lease = await registry.acquire(input);
  assert.equal(lease.page_resources,'public_https');
  assert.equal(lease.embedded_origins, undefined);
  const args = { profile:grant.profile, token:lease.token, client:grant.client, owner:grant.owner };
  await assert.rejects(registry.operation('owned_status',{...args,owner:'other'}), {code:'NOT_OWNER'});
  await assert.rejects(registry.operation('pin',args), forbidden);
  await assert.rejects(registry.operation('add_origins',{...args, origins:['https://cdn.example']}), forbidden);
  await assert.rejects(registry.operation('handoff',{...args,to_client:'other'}), forbidden);
  await assert.rejects(registry.operation('snapshot',{...args,token:'wrong'}), {code:'NOT_OWNER'});
  assert.equal((await registry.operation('handoff',args)).state, 'user_handoff');
  await assert.rejects(registry.operation('click',args), { code:'HANDOFF_ACTIVE' });
  assert.equal((await registry.operation('resume',args)).page_resources, 'public_https');
  await registry.operation('release',args);
  await assert.rejects(registry.acquire(input), {code:'FRESH_PROFILE_REQUIRED'});
  await assert.rejects(new Registry(options).acquire({...input,page_resources:undefined}), {code:'FRESH_PROFILE_REQUIRED'});
});

test('client fails closed on an older broker and checks cached policies', async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(),'public-client-'));
  t.after(() => fs.rmSync(state, { recursive:true, force:true }));
  let old = true;
  const client = new BrowserClient({ ...grant, state, request: async body => {
    if (body.operation === 'owned_status') return input;
    assert.equal(body.operation,'acquire_public_https');
    if (old) throw Object.assign(new Error(), { code: 'UNKNOWN_OPERATION' });
    return {...input,token:'synthetic'};
  } });
  await assert.rejects(client.call('acquire', input), {code:'UNKNOWN_OPERATION'});
  old = false;
  assert.equal((await client.call('acquire', input)).page_resources, 'public_https');
  assert.equal((await client.call('acquire', input)).page_resources, 'public_https');
  for (const changed of [{page_resources:undefined}, {embedded_origins:[]}, {origins:['https://other.example']}])
    await assert.rejects(client.call('acquire',{...input,...changed}),{code:'ORIGIN_CHANGE'});
});

test('public rendering is tied to the parent at dispatch and again after DNS resolution', async t => {
  const owner = profile();
  let url = grant.origins[0];
  const page = { url: () => url };
  const cdn = 'https://93.184.216.34/public';
  assert.equal(permitsRequest(owner,page,'resource',cdn),false);
  for (const kind of ['frame','resource']) {
    assert.equal(await permitsBrowserRequest(owner,page,kind,cdn),true);
    assert.equal(await permitsBrowserRequest(owner,page,kind,'https://192.168.0.5'),false);
    assert.equal(await permitsBrowserRequest(owner,page,kind,'http://93.184.216.34'),false);
    assert.equal(await permitsBrowserRequest({...owner,lease:{embeddedOrigins:[]}},page,kind,cdn),false);
  }
  for (const kind of ['navigation','unknown']) assert.equal(await permitsBrowserRequest(owner,page,kind,cdn),false);
  const pending = Promise.withResolvers();
  t.mock.method(PublicDestinations.prototype,'check',() => pending.promise);
  const result = permitsBrowserRequest(owner,page,'resource','https://cdn.example/image');
  url = 'https://other.example';
  pending.resolve(true);
  assert.equal(await result,false);
  url = 'about:blank';
  assert.equal(await permitsBrowserRequest(owner,page,'frame',cdn),false);
});

test('Chrome renders public dependencies and nested requests but exports only the approved page', async t => {
  // All responses are synthetic. Only the fixture names resolve in the policy.
  t.mock.method(PublicDestinations.prototype, 'check', async host =>
    ['page.example', 'images.example','scripts.example','frames.example','data.example'].includes(host));
  const browser = await chromium.launch({ headless:true,
    ...(fs.existsSync('/usr/bin/google-chrome-stable') ? {executablePath:'/usr/bin/google-chrome-stable'} : {}) });
  t.after(() => browser.close());
  const runtime = new Runtime(), p = profile();
  const session = { context:await browser.newContext(), pages:new Map(),refs:new Map() };
  runtime.sessions.set(p.profile,session);
  const delivered = [];
  const fixture = {
    'https://page.example/': ['text/html', `<div id="script">waiting</div><p id="result">waiting</p>
      <script>onmessage=e=>document.querySelector('#result').textContent=e.data;</script>
      <script src="https://scripts.example/app.js"></script>
      <div id="worker">waiting</div>
      <script>new Worker('/worker.js').onmessage=event=>document.querySelector('#worker').textContent=event.data;</script>
      <img src="https://images.example/icon" onload="this.after('image loaded')">
      <iframe role="button" src="https://frames.example/start"></iframe>
      <img src="https://127.0.0.1/private?hidden=never"><a href="https://frames.example/out">Outbound</a>
      <button onclick="document.querySelector('#script').textContent='approved click'">Allowed</button>`],
    'https://page.example/worker.js': ['application/javascript',
      "fetch('/worker-data').then(r=>r.text()).then(text=>postMessage(text))"],
    'https://page.example/worker-data': ['text/plain','worker loaded'],
    'https://scripts.example/app.js': ['application/javascript', "document.querySelector('#script').textContent='script loaded'"],
    'https://images.example/icon': ['image/svg+xml','<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"/>'],
    'https://frames.example/start': ['text/html', `<button>FRAME PRIVATE</button>
      <iframe src="https://page.example/inside"></iframe>
      <script src="https://data.example/nested.js"></script>`],
    'https://data.example/nested.js': ['application/javascript',"parent.postMessage('nested loaded','https://page.example')"],
    'https://page.example/inside': ['text/html','<button>DESCENDANT PRIVATE</button>'],
  };
  // Keep the real runtime routing and Chrome frame tree. Replace only the
  // final transport after the guard accepts a request. No live network I/O.
  const routeRequest = runtime.routeRequest.bind(runtime);
  runtime.routeRequest = (route, owner) => routeRequest({
    request: () => route.request(), abort: code => route.abort(code),
    continue: () => {
      const url = route.request().url();
      delivered.push(url);
      if (!Object.hasOwn(fixture,url)) return route.abort();
      const [contentType,body] = fixture[url];
      return route.fulfill({contentType,body});
    },
  },owner);
  await runtime.watchContext(p,session);
  const page = await session.context.newPage();
  const tab_id = [...session.pages.keys()][0];
  const call = (op,extra={}) => runtime.operation(op,{tab_id,...extra},p);
  await call('navigate',{url:'https://page.example/'});
  await page.waitForLoadState('load',{timeout:8000});
  await page.getByText('worker loaded').waitFor({timeout:3000});
  const result = await call('snapshot');
  assert.deepEqual(result.frames.map(f => f.origin),grant.origins);
  assert.deepEqual(result.visible_embedded_origins,['https://frames.example']);
  assert.ok(delivered.includes('https://page.example/inside'));
  for (const proof of ['script loaded','image loaded','nested loaded','worker loaded']) assert.ok(result.frames[0].text.includes(proof), proof);
  assert.ok(!JSON.stringify(result).match(/PRIVATE|never|hidden=/));
  assert.ok(!result.frames[0].controls.some(c => c.tag==='iframe'));
  assert.ok(!delivered.some(u => u.includes('127.0.0.1')));
  assert.ok(result.blocked_resources.some(r=>r.origin==='https://127.0.0.1'));
  await assert.rejects(call('click',{ref:'invented'}),{code:'STALE_REF'});
  for (const op of ['navigate','new_tab']) await assert.rejects(call(op,{url:'https://frames.example/out'}),{code:'URL_BLOCKED'});
  for (const op of ['screenshot','click_at']) await assert.rejects(call(op),{code:'SCOPED_CAPTURE'});
  const ref = result.frames[0].controls.find(c=>c.label==='Allowed').ref;
  await call('click',{ref});
  assert.ok((await call('snapshot')).frames[0].text.includes('approved click'));
  await assert.rejects(call('fetch',{url:'https://frames.example/start'}));
  await assert.rejects(call('snapshot',{tab_id:'another-task'}),{code:'TAB_REQUIRED'});
});

test('redirect guard checks every destination, distinguishes documents, and never returns paths or credentials', async t => {
  const session = new EventEmitter();
  const page = { context: () => ({newCDPSession:async () => session}), url:()=>grant.origins[0] };
  const blocked = new BlockedRequests();
  const owner = profile();
  const decisions = [];
  session.send = async (method, input) => {
    if (method === 'Page.getFrameTree') return { frameTree:{frame:{id:'top'}} };
    if (method.startsWith('Fetch.') && input.requestId) decisions.push([method,input.requestId]);
  };
  t.mock.method(PublicDestinations.prototype, 'check', async host => host !== 'lan.example');
  await guardRedirects(page, owner, blocked, () => assert.fail());
  const hop = async (id, url, resourceType = 'Image', frameId = 'top') => {
    session.emit('Fetch.requestPaused',{requestId:id, frameId, resourceType, redirectedRequestId:'previous',
      request:{url,headers:{Authorization:'must not appear'}}});
    await new Promise(resolve => setImmediate(resolve));
  };
  await hop('asset','https://images.example/asset');
  await hop('frame','https://frames.example/frame','Document','child');
  await hop('approved','https://page.example/new','Document');
  await hop('other','https://frames.example/secret?private=hidden','Document');
  await hop('private-ip','https://[::1]/secret?private=hidden','Script');
  await hop('private-name','https://lan.example/path#private','Document','child');
  await hop('downgrade','http://images.example/private');
  await hop('userinfo','https://FAKE:FAKE@images.example/private','Fetch');
  assert.deepEqual(decisions.map(([method,id])=>method==='Fetch.continueRequest' ? id : null).filter(Boolean),
    ['asset','frame','approved']);
  assert.equal(decisions.filter(([method]) => method === 'Fetch.failRequest').length,5);
  assert.doesNotMatch(JSON.stringify(blocked.summary(page)), /hidden|secret|private|FAKE|Authorization|must not appear/);
  assert.deepEqual(blocked.summary(page).blocked_navigation_origins,['https://frames.example']);
});
