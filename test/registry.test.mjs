import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/registry.mjs';
import { BrowserClient } from '../src/client.mjs';
import { allowedUrl, normalizeOrigin, safeDownloadName } from '../src/common.mjs';
import { HANDOFF_REVIEW_MS, LEASE_GRACE_MS, previewCleanup } from '../src/cleanup.mjs';

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'browser-test-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let clock=Date.now(); const live=new Set(),stopped=[];
  const activity = { viewers: 0, downloads: 0 };
  const runtime={has:p=>live.has(p),start:async p=>{live.add(p.profile);},stop:async p=>{stopped.push(p);live.delete(p);},operation:async()=>({done:true}),activity:()=>activity};
  const registry=new Registry({state:path.join(dir,'state'),profileRoot:path.join(dir,'profiles'),runtime,now:()=>clock,...options});
  const acquire=(overrides={})=>registry.acquire({profile:'fixture',client:'test-agent',owner:'task-one',task:'Read authorized documents',origins:['https://example.com'],...overrides});
  return {dir,registry,runtime,acquire,stopped,activity,advance:ms=>{clock+=ms;}};
}
test('two agents cannot race into one profile; a capability is required for operations',async t=>{
  const f=fixture(t);const results=await Promise.allSettled([f.acquire(),f.acquire({client:'claude',owner:'task-two'})]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'BUSY');
  await assert.rejects(f.registry.operation('navigate',{profile:'fixture',token:'0'.repeat(64)}),{code:'NOT_OWNER'});
  assert.equal(JSON.stringify(f.registry.inventory()).includes(results.find(r=>r.status==='fulfilled').value.token),false);
});
test('expiry stops only owned runtime and preserves profile metadata/downloads',async t=>{
  const f=fixture(t,{cleanupMode:'apply'});await f.acquire({ttl_minutes:2});f.advance(120_000);
  await f.registry.sweep();assert.deepEqual(f.stopped,[]);
  f.advance(LEASE_GRACE_MS);await f.registry.sweep();
  assert.deepEqual(f.stopped,['fixture']);assert.equal(f.registry.inventory().profiles[0].owner,null);assert.deepEqual(f.registry.inventory().profiles[0].origins,['https://example.com']);
});
test('a permanent pin survives handoff, reload and expiry and requires unpin before release', async t => {
  const f = fixture(t, { cleanupMode: 'apply' });
  const { token } = await f.acquire({ ttl_minutes: 2 });
  const args = { profile: 'fixture', token };
  await assert.rejects(f.registry.operation('pin', { ...args, token: '0'.repeat(64), reason: 'Routine monitor' }), { code: 'NOT_OWNER' });
  const pinned = await f.registry.operation('pin', { ...args, reason: 'Routine monitor' });
  assert.equal(pinned.owner.expires_at, null);
  assert.equal(pinned.permanent_pin.reason, 'Routine monitor');
  await f.registry.operation('handoff', args);
  await f.registry.operation('resume', args);
  f.advance(120_000 + LEASE_GRACE_MS);
  await f.registry.sweep();
  assert.deepEqual(f.stopped, []);
  const restored = new Registry({ state: path.join(f.dir, 'state'), profileRoot: path.join(f.dir, 'profiles'), runtime: f.runtime, cleanupMode: 'apply' });
  assert.deepEqual(restored.inventory().profiles[0].permanent_pin, pinned.permanent_pin);
  assert.match(restored.previewCleanup()[0].reason, /Permanently pinned/);
  await assert.rejects(restored.operation('release', { ...args, end_handoff: true }), { code: 'PERMANENT_PIN' });
  const unpinned = await restored.operation('unpin', args);
  assert.equal(unpinned.permanent_pin, null);
  assert.ok(unpinned.owner.expires_at);
  await restored.operation('release', args);
  assert.deepEqual(f.stopped, ['fixture']);
});
test('dry run reports expiration without stopping even when another task tries to acquire', async t => {
  const f = fixture(t);
  await f.acquire({ ttl_minutes: 2 });
  f.advance(120_000 + LEASE_GRACE_MS);
  const stateFile = path.join(f.dir, 'state/profiles.json');
  const before = fs.readFileSync(stateFile, 'utf8');
  assert.equal(f.registry.previewCleanup()[0].action, 'would_close');
  await f.registry.sweep();
  await assert.rejects(f.acquire({ client: 'claude', owner: 'task-two' }), { code: 'BUSY' });
  assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
  assert.deepEqual(f.stopped, []);
});
test('a viewer, a download, and a protected profile block both cleanup paths', async t => {
  const f = fixture(t, { cleanupMode: 'apply', protectedProfiles: ['monitor'] });
  await f.acquire({ ttl_minutes: 2 });
  await f.acquire({ profile: 'monitor', ttl_minutes: 2 });
  f.advance(120_000 + LEASE_GRACE_MS);
  f.activity.viewers = 1;
  assert.match(f.registry.previewCleanup()[0].reason, /viewer/);
  await f.registry.sweep();
  await assert.rejects(f.acquire({ client: 'claude', owner: 'task-two' }), { code: 'BUSY' });
  f.activity.viewers = 0;
  f.activity.downloads = 1;
  assert.match(f.registry.previewCleanup()[0].reason, /download/);
  await f.registry.sweep();
  assert.deepEqual(f.stopped, []);
  f.activity.downloads = 0;
  await f.registry.sweep();
  assert.deepEqual(f.stopped, ['fixture']);
  assert.match(f.registry.previewCleanup().find(p => p.profile === 'monitor').reason, /Protected/);
});
test('a queued operation is protected and a completed operation and heartbeat renew the lease', async t => {
  const f = fixture(t, { cleanupMode: 'apply' });
  const { token } = await f.acquire({ ttl_minutes: 2 });
  const args = { profile: 'fixture', token };
  const started = Promise.withResolvers(), done = Promise.withResolvers();
  f.runtime.operation = () => { started.resolve(); return done.promise; };
  const operation = f.registry.operation('navigate', args);
  await started.promise;
  f.advance(120_000 + LEASE_GRACE_MS);
  assert.match(f.registry.previewCleanup()[0].reason, /queued or running/);
  await f.registry.sweep();
  assert.deepEqual(f.stopped, []);
  done.resolve({ done: true });
  await operation;
  assert.match(f.registry.previewCleanup()[0].reason, /current/);
  f.advance(121_000);
  assert.match(f.registry.previewCleanup()[0].reason, /grace period/);
  await f.registry.operation('heartbeat', args);
  assert.match(f.registry.previewCleanup()[0].reason, /current/);
  f.advance(120_000 + LEASE_GRACE_MS);
  await Promise.all([f.registry.sweep(), f.registry.operation('heartbeat', args)]);
  assert.deepEqual(f.stopped, []);
  assert.match(f.registry.previewCleanup()[0].reason, /current/);
});
test('old handoffs are review-only and a returning viewer resets the review clock', async t => {
  const f = fixture(t, { cleanupMode: 'apply' });
  const { token } = await f.acquire({ ttl_minutes: 2 });
  await f.registry.operation('handoff', { profile: 'fixture', token });
  f.advance(HANDOFF_REVIEW_MS);
  assert.equal(f.registry.previewCleanup()[0].action, 'review');
  await f.registry.sweep();
  assert.deepEqual(f.stopped, []);
  f.activity.viewers = 1;
  assert.match(f.registry.previewCleanup()[0].reason, /viewer is connected/);
  f.activity.viewers = 0;
  f.registry.noteViewerActivity('fixture');
  assert.equal(f.registry.previewCleanup()[0].action, 'keep');
});
test('legacy live inventory cannot classify an expired lease as safe to close', async () => {
  const calls = [];
  const result = await previewCleanup(async request => {
    calls.push(request.operation);
    if (request.operation === 'cleanup_preview') throw Object.assign(Error(), { code: 'UNKNOWN_OPERATION' });
    return { profiles: [
      { profile: 'old', browser: 'running', state: 'owned', owner: { expires_at: new Date(0).toISOString() } },
      { profile: 'login', browser: 'running', state: 'user_handoff', owner: { expires_at: null } },
    ], existing_services: [] };
  }, 'local');
  assert.deepEqual(calls, ['cleanup_preview', 'inventory']);
  assert.equal(result.would_close, 0);
  assert.deepEqual(result.profiles.map(p => p.action), ['review', 'keep']);
});
test('human MFA handoff is pinned, cannot be clicked/released, and survives idempotent acquire',async t=>{
  const f=fixture(t),request=b=>b.operation==='acquire'?f.registry.acquire(b):f.registry.operation(b.operation,b);
  const c=new BrowserClient({client:'test-agent',owner:'task-one',request,state:path.join(f.dir,'clients')});
  await c.call('acquire',{profile:'fixture',task:'Read documents',origins:['https://example.com'],ttl_minutes:2});
  await c.call('handoff',{profile:'fixture'});f.advance(500_000);await f.registry.sweep();
  assert.equal((await c.call('acquire',{profile:'fixture',task:'Read documents'})).state,'user_handoff');assert.deepEqual(f.stopped,[]);
  await assert.rejects(c.call('click',{profile:'fixture'}),{code:'HANDOFF_ACTIVE'});
  await assert.rejects(c.call('release',{profile:'fixture'}),{code:'HANDOFF_ACTIVE'});
  await c.call('resume',{profile:'fixture'});await c.call('release',{profile:'fixture'});assert.deepEqual(f.stopped,['fixture']);
});
test('explicit agent handoff rotates ownership and revokes the original capability',async t=>{
  const f=fixture(t),a=await f.acquire();await f.registry.operation('handoff',{profile:'fixture',token:a.token,to_client:'claude'});
  await assert.rejects(f.registry.operation('release',{profile:'fixture',token:a.token}),{code:'HANDOFF_ACTIVE'});
  const b=await f.acquire({client:'claude',owner:'review-task'});assert.notEqual(a.token,b.token);
  await assert.rejects(f.registry.operation('snapshot',{profile:'fixture',token:a.token}),{code:'NOT_OWNER'});
  assert.equal(f.registry.inventory().profiles[0].owner.client,'claude');assert.deepEqual(f.stopped,[]);
});
test('origin changes are explicit; unsafe schemes, credential URLs and suffix spoofing are rejected',async t=>{
  const f=fixture(t),a=await f.acquire();await assert.rejects(f.acquire({origins:['https://evil.invalid']}),{code:'ORIGIN_CHANGE'});
  for(const u of ['http://example.com','https://user:secret@example.com','https://example.com/path'])assert.throws(()=>normalizeOrigin(u));
  for(const u of ['file:///etc/passwd','javascript:alert(1)','data:text/html,test','https://example.com.evil.invalid','https://u:p@example.com'])assert.throws(()=>allowedUrl(u,['https://example.com']));
  await f.registry.operation('add_origins',{profile:'fixture',token:a.token,origins:['https://login.example.com']});assert.equal(f.registry.inventory().profiles[0].origins.length,2);
});
test('new leases can browse without a list and can opt into explicit origins', async t => {
  const f = fixture(t);
  const open = await f.acquire({ origins: undefined });
  assert.equal(open.origins, null);
  assert.equal(allowedUrl('https://another.example/path', open.origins), 'https://another.example/path');
  assert.equal(allowedUrl('http://127.0.0.1:3000/', open.origins), 'http://127.0.0.1:3000/');
  for (const url of ['file:///tmp/example', 'javascript:alert(1)', 'https://user:secret@example.com/'])
    assert.throws(() => allowedUrl(url, open.origins), { code: 'URL_BLOCKED' });
  await f.registry.operation('add_origins', { profile: 'fixture', token: open.token, origins: ['https://example.com'] });
  assert.equal(f.registry.inventory().profiles[0].origins, null);
  await f.registry.operation('release', { profile: 'fixture', token: open.token });
  const restricted = await f.acquire({ origins: ['https://example.com'] });
  assert.deepEqual(restricted.origins, ['https://example.com']);
  assert.throws(() => allowedUrl('https://another.example/', restricted.origins), { code: 'URL_BLOCKED' });
});

test('audit is private and excludes purpose, page contents, URL parameters and lease tokens',async t=>{
  const f=fixture(t),a=await f.acquire({task:'PRIVATE-TASK-TEXT'});await f.registry.operation('snapshot',{profile:'fixture',token:a.token,url:'https://example.com?secret=DO-NOT-LOG'});
  const file=path.join(f.dir,'state/audit.jsonl'),log=fs.readFileSync(file,'utf8');for(const text of [a.token,'PRIVATE-TASK-TEXT','DO-NOT-LOG'])assert.equal(log.includes(text),false);
  assert.equal(fs.statSync(file).mode&0o777,0o600);
});
test('credential overrides require ownership and log only their outcome',async t=>{
  const f=fixture(t),a=await f.acquire();
  f.runtime.operation=async()=>({filled:true,submitted:false,override_used:true});
  const args={profile:'fixture',token:a.token,user_approved_override:{item_id:'PRIVATE-ITEM-ID',origin:'https://PRIVATE-HOST'}};
  await assert.rejects(f.registry.operation('credential_fill',{...args,token:'0'.repeat(64)}),{code:'NOT_OWNER'});
  await f.registry.operation('credential_fill',args);
  const log=fs.readFileSync(path.join(f.dir,'state/audit.jsonl'),'utf8');
  assert.match(log,/user_approved_override/);
  for(const value of [a.token,'PRIVATE-ITEM-ID','PRIVATE-HOST'])assert.equal(log.includes(value),false);
});
test('download names cannot escape their private directory',()=>{
  assert.equal(safeDownloadName('../../secret.pdf'),'secret.pdf');assert.equal(safeDownloadName('..\\..\\secret.pdf'),'secret.pdf');assert.equal(safeDownloadName('..'),'download');
});
test('custom operations retain owner, handoff and private audit guards',async t=>{
  const f=fixture(t),a=await f.acquire();
  const args={profile:'fixture',token:a.token,portal_key:'PRIVATE-REPO-KEY',username_ref:'PRIVATE-USERNAME-REF',password_ref:'PRIVATE-PASSWORD-REF'};
  await assert.rejects(f.registry.operation('fixture_local_operation',{...args,token:'0'.repeat(64)}),{code:'NOT_OWNER'});
  await f.registry.operation('handoff',{profile:'fixture',token:a.token});
  await assert.rejects(f.registry.operation('fixture_local_operation',args),{code:'HANDOFF_ACTIVE'});
  await f.registry.operation('resume',{profile:'fixture',token:a.token});
  await f.registry.operation('fixture_local_operation',args);
  const log=fs.readFileSync(path.join(f.dir,'state/audit.jsonl'),'utf8');
  for(const value of [a.token,args.portal_key,args.username_ref,args.password_ref])assert.equal(log.includes(value),false);
});
test('state loads without network/model calls and retains a pinned handoff',async t=>{
  const f=fixture(t),a=await f.acquire();await f.registry.operation('handoff',{profile:'fixture',token:a.token});
  const restored=new Registry({state:path.join(f.dir,'state'),profileRoot:path.join(f.dir,'profiles'),runtime:f.runtime});assert.equal(restored.inventory().profiles[0].state,'user_handoff');
});
test('inventory carries client identity for private audit without task, lease or page contents',async t=>{
  const f=fixture(t);let observed;
  const client=new BrowserClient({client:'chatgpt',owner:'PRIVATE-OWNER',state:path.join(f.dir,'clients'),request:async body=>{observed=body;return {profiles:[]};}});
  await client.call('inventory');assert.deepEqual(observed,{operation:'inventory',client:'chatgpt'});
});

test('page dependencies must be exact, separately approved and scoped to a restricted lease', async t => {
  const f = fixture(t), dep = 'https://assets.example';
  for (const value of [null, dep, [false], ['*'], ['https://*.example'], ['https://one.example/*'],
    ['https://one.example/path/..'], ['https://one.example?'], ['https://one.example#frag'],
    ['https://u:p@one.example'], ['http://one.example'], Array(21).fill(dep)])
    await assert.rejects(f.acquire({ embedded_origins: value }), { code: 'INVALID_ORIGIN' });
  await assert.rejects(f.acquire({ origins: [], embedded_origins: [] }), { code: 'INVALID_ORIGIN' });
  await assert.rejects(f.acquire({ embedded_origins: ['https://EXAMPLE.com:443/'] }), { code: 'ORIGIN_OVERLAP' });
  const lease = await f.acquire({ embedded_origins: [dep + '/', dep] });
  const args = { profile: 'fixture', token: lease.token };
  assert.deepEqual(lease.origins, ['https://example.com']);
  assert.deepEqual(lease.embedded_origins, [dep]);
  await assert.rejects(f.registry.operation('add_origins', { ...args, origins: [dep] }), { code: 'ORIGIN_OVERLAP' });
  const pending = await f.registry.operation('handoff', args);
  assert.equal(pending.state, 'user_handoff');
  assert.deepEqual(pending.embedded_origins, [dep]);
  const restored = new Registry({ state: path.join(f.dir, 'state'), profileRoot: path.join(f.dir, 'profiles'), runtime: f.runtime });
  assert.deepEqual(restored.inventory().profiles[0].embedded_origins, [dep]);
  await assert.rejects(f.acquire({ embedded_origins: [] }), { code: 'BUSY' });
  await f.registry.operation('resume', args);
  await f.registry.operation('release', args);
  assert.equal((await f.acquire()).embedded_origins, undefined);
  const log = fs.readFileSync(path.join(f.dir, 'state', 'audit.jsonl'), 'utf8');
  assert.equal(log.includes(dep) || log.includes(lease.token), false);
});

test('an agent handoff preserves the scoped list and does not silently broaden it', async t => {
  const f = fixture(t), embedded_origins = ['https://assets.example'];
  const { token } = await f.acquire({ embedded_origins });
  await f.registry.operation('handoff', { profile: 'fixture', token, to_client: 'next-agent' });
  const recipient = { client: 'next-agent', owner: 'next-task' };
  await assert.rejects(f.acquire({ ...recipient, embedded_origins: [] }), { code: 'ORIGIN_CHANGE' });
  const acquired = await f.acquire(recipient);
  assert.deepEqual(acquired.embedded_origins, embedded_origins);
  await assert.rejects(f.registry.operation('owned_status', { profile: 'fixture', token }), { code: 'NOT_OWNER' });
});

test('scoped acquisition cannot reuse an older broker or reconfigure a cached handoff', async t => {
  const f = fixture(t);
  const options = { client: 'test-agent', owner: 'task-one', state: path.join(f.dir, 'client') };
  const input = { profile: 'fixture', task: 'Test', origins: ['https://example.com'], embedded_origins: ['https://assets.example'] };
  const old = new BrowserClient({ ...options, request: async body => {
    assert.equal(body.operation, 'acquire_scoped');
    throw Object.assign(new Error('unsupported'), { code: 'UNKNOWN_OPERATION' });
  } });
  await assert.rejects(old.call('acquire', input), { code: 'UNKNOWN_OPERATION' });
  const client = new BrowserClient({ ...options, request: args => args.operation === 'acquire_scoped'
    ? f.registry.acquire(args) : f.registry.operation(args.operation, args) });
  await client.call('acquire', input);
  await client.call('handoff', { profile: 'fixture' });
  for (const change of [{ embedded_origins: [] }, { origins: [] }, { embedded_origins: ['https://assets.example/path'] }])
    await assert.rejects(client.call('acquire', { ...input, ...change }), { code: 'ORIGIN_CHANGE' });
  const result = await client.call('acquire', input);
  assert.equal(result.state, 'user_handoff');
  assert.deepEqual(result.embedded_origins, input.embedded_origins);
  assert.equal(Object.hasOwn(result, 'token'), false);
});
