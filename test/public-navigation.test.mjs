import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright';
import { Registry } from '../src/registry.mjs';
import { BrowserClient } from '../src/client.mjs';
import { Runtime } from '../src/runtime.mjs';
import { PublicDestinations } from '../src/public-address.mjs';
import { BlockedRequests, guardRedirects, permitsBrowserRequest } from '../src/page-resources.mjs';

const grant = { client:'demo', owner:'test-owner', task:'Read a public sign-in page',
  profile:'new-web-task', navigation:'public_https' };
const acquire = { ...grant, page_resources:'public_https' };
const refusal = { code:'RESOURCE_AUTHORIZATION' };
const owner = () => ({ profile: grant.profile, downloads:[], origins:[],
  lease:{ navigation:'public_https', pageResources:'public_https', embeddedOrigins:[] } });
const portal = 'https://portal.example', login = 'https://signin.example', asset = 'https://assets.example';

function tmp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'public-navigation-'));
  t.after(() => fs.rmSync(root,{recursive:true, force:true}));
  return root;
}

test('navigation requires a separate exact owner, task and profile grant, and both modes', async t => {
  const root = tmp(t);
  const options = { state:path.join(root,'state'),profileRoot:path.join(root,'profiles'),
    runtime:{ has:()=>true, start:async()=>{}, stop:async()=>{} } };
  const registry = new Registry({...options,publicTask:grant});
  await assert.rejects(new Registry(options).acquire(acquire),refusal);
  for (const change of [{owner:'other'}, {client:'other'}, {task:'other'}, {profile:'personal'},
    {profile:'old'}, {navigation:'*'}, {navigation:undefined}, {page_resources:undefined},
    {origins:[portal]}, {embedded_origins:[]}])
    await assert.rejects(registry.acquire({...acquire,...change}),refusal);
  for (const bad of [{...grant,origins:[portal]}, {...grant,task:undefined},
    {...grant,navigation:undefined,origins:[portal]}])
    await assert.rejects(new Registry({...options,publicTask:bad}).acquire(acquire),refusal);
  options.runtime.shared = true;
  await assert.rejects(registry.acquire(acquire),refusal);
  options.runtime.shared = false;
  const result = await registry.acquire(acquire);
  assert.deepEqual(result.origins,[]);
  assert.equal(result.navigation,'public_https');
  assert.equal(result.page_resources,'public_https');
  const args = {profile:grant.profile,client:grant.client,owner:grant.owner,token:result.token};
  await assert.rejects(registry.operation('owned_status',{...args,owner:'wrong'}),{code:'NOT_OWNER'});
  await assert.rejects(registry.operation('add_origins',{...args,origins:[login]}),refusal);
  await assert.rejects(registry.operation('handoff',{...args,to_client:'other'}),refusal);
  assert.equal((await registry.operation('handoff',args)).state,'user_handoff');
  for (const op of ['click','navigate','snapshot','release'])
    await assert.rejects(registry.operation(op,args),{code:'HANDOFF_ACTIVE'});
  assert.equal((await registry.operation('resume',args)).navigation,'public_https');
  await registry.operation('release',args);
  await assert.rejects(registry.acquire(acquire),{code:'FRESH_PROFILE_REQUIRED'});
});

test('public-web requests cannot silently downgrade on an old broker or change on reconnect',async t=>{
  let old=true;
  const client=new BrowserClient({...grant,state:tmp(t),request:async body=>{
    if(body.operation==='owned_status')return {...acquire,origins:[],owner:grant};
    assert.equal(body.operation,'acquire_public_web');
    if(old)throw Object.assign(Error(),{code:'UNKNOWN_OPERATION'});
    return {...acquire,origins:[],token:'synthetic'};
  }});
  await assert.rejects(client.call('acquire',acquire),{code:'UNKNOWN_OPERATION'});
  old=false;
  for(let n=0;n<2;n++) assert.equal((await client.call('acquire',acquire)).navigation,'public_https');
  for(const change of [{task:'different'}, {navigation:undefined}, {page_resources:undefined}, {origins:[login]}])
    await assert.rejects(client.call('acquire',{...acquire,...change}),{code:'ORIGIN_CHANGE'});
});

test('every redirect hop, including a private hop, is checked and only origins enter diagnostics',async t=>{
  const allowed = new Set(['portal.example','signin.example','assets.example']);
  t.mock.method(PublicDestinations.prototype,'check',async host=>allowed.has(host));
  const p=owner(), blocked=new BlockedRequests(), session=new EventEmitter();
  const page={context:()=>({newCDPSession:async()=>session}),url:()=>portal+'/'};
  const results=[];
  session.send=async (op,args)=>{
    if(op==='Page.getFrameTree') return {frameTree:{frame:{id:'top'}}};
    if(args.requestId)results.push([op,args.requestId]);
  };
  assert.ok(await permitsBrowserRequest(p,page,'navigation',portal));
  await guardRedirects(page,p,blocked,()=>assert.fail('guard not available'));
  const hop=async (requestId,url,resourceType='Document')=>{
    session.emit('Fetch.requestPaused',{requestId,redirectedRequestId:'previous',frameId:'top',
      resourceType,request:{url,headers:{Authorization:'redacted-example'}}});
    await new Promise(resolve=>setImmediate(resolve));
  };
  await hop('login',login+'/enter?code=example-secret');
  await hop('cdn',asset+'/image','Image');
  await hop('private','https://192.168.1.10/internal?key=sensitive');
  await hop('local','https://localhost/only','Fetch');
  await hop('loop','https://[::1]/private','Image');
  await hop('http','http://signin.example/');
  await hop('userinfo','https://demo:demo@portal.example/auth');
  allowed.delete('signin.example');
  await hop('changed-dns',login+'/again');
  assert.deepEqual(results.filter(([op])=>op==='Fetch.continueRequest').map(([,id])=>id),['login','cdn']);
  assert.equal(results.filter(([op])=>op==='Fetch.failRequest').length,6);
  assert.doesNotMatch(JSON.stringify(blocked.summary(page)),/example-secret|sensitive|Authorization|redacted-example|demo|enter|internal/);
});

test('Chrome follows a public sign-in link, scopes controls to the current document, and rejects local targets',async t=>{
  // All documents and DNS answers are fixtures. Only replace transport after
  // the production guard accepts each request, including third-party assets.
  t.mock.method(PublicDestinations.prototype,'check',async host=>
    ['portal.example','signin.example','assets.example'].includes(host));
  const browser = await chromium.launch({ headless:true,
    ...(fs.existsSync('/usr/bin/google-chrome-stable') ? {executablePath:'/usr/bin/google-chrome-stable'} : {}) });
  t.after(()=>browser.close());
  const runtime=new Runtime(), p=owner();
  const live={context:await browser.newContext(), pages:new Map(), refs:new Map()};
  runtime.sessions.set(p.profile,live);
  const seen=[];
  const pages=new Map([
    [portal+'/', ['text/html','<a href="'+login+'/entry">Sign in</a><iframe src="'+login+'/external"></iframe>']],
    [login+'/external',['text/html','<button>Opaque frame text</button>']],
    [login+'/entry',['text/html','<p>Identity</p><button onclick="this.innerText=\'Confirmed\'">Show</button>'+
      '<iframe src="'+portal+'/nested"></iframe><iframe src="/same"></iframe>'+
      '<script src="'+asset+'/app.js"></script><img src="https://127.0.0.1/private">']],
    [portal+'/nested',['text/html','<button>Prior private control</button>']],
    [login+'/same',['text/html','<button>Same origin</button>']],
    [asset+'/app.js',['application/javascript','document.body.append("script loaded")']],
  ]);
  const routeRequest=runtime.routeRequest.bind(runtime);
  runtime.routeRequest=(route,profile)=>routeRequest({
    request:()=>route.request(), abort:code=>route.abort(code), continue:()=>{
      const url=route.request().url();
      seen.push(url);
      if(!pages.has(url))return route.abort();
      const [contentType,body]=pages.get(url);
      return route.fulfill({contentType,body});
    }
  },profile);
  await runtime.watchContext(p,live);
  const page=await live.context.newPage(), tab_id=[...live.pages.keys()][0];
  const call=(op,args={})=>runtime.operation(op,{tab_id,...args},p);
  for(const url of ['https://127.0.0.1/', 'https://localhost/', 'https://[::1]/','http://portal.example',
    'file:///tmp/example','javascript:void(0)','data:text/plain,blocked','https://user:fake@portal.example/']){
    await assert.rejects(call('new_tab',{url}),{code:'URL_BLOCKED'});
    await assert.rejects(call('navigate',{url}),{code:'URL_BLOCKED'});
  }
  assert.equal(live.pages.size,1);
  assert.equal(seen.length,0);
  await call('navigate',{url:portal});
  await page.waitForLoadState('load',{timeout:6000});
  const first=await call('snapshot');
  assert.deepEqual(first.frames.map(f=>f.origin),[portal]);
  assert.deepEqual(first.loaded_embedded_origins,[login]);
  assert.doesNotMatch(JSON.stringify(first),/Opaque frame text/);
  const link=first.frames[0].controls.find(c=>c.label==='Sign in').ref;
  await call('click',{ref:link});
  await page.waitForURL(login+'/entry',{timeout:6000});
  await page.waitForLoadState('load',{timeout:6000});
  const second=await call('snapshot');
  assert.equal(second.url,login+'/entry');
  assert.deepEqual(second.frames.map(f=>f.origin),[login,login]);
  assert.match(second.frames[0].text,/script loaded/);
  assert.deepEqual(second.loaded_embedded_origins,[portal]);
  assert.doesNotMatch(JSON.stringify(second),/Prior private control/);
  assert.ok(seen.includes(portal+'/nested') && seen.includes(login+'/external') && seen.includes(asset+'/app.js'));
  assert.ok(!seen.some(url=>url.includes('127.0.0.1')));
  await assert.rejects(call('click',{ref:link}),{code:'STALE_REF'});
  await assert.rejects(call('screenshot'),{code:'SCOPED_CAPTURE'});
  const current=second.frames[0].controls.find(c=>c.label==='Show');
  await call('click',{ref:current.ref});
  assert.match((await call('snapshot')).frames[0].text,/Confirmed/);
  await call('navigate',{url:portal});
  assert.equal((await call('snapshot')).url,portal+'/');
  assert.deepEqual(p.origins,[]);
});
