#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { STATE, SOCKET, PROFILE_ROOT, DEFAULT_WEB_PORT, BrowserError, privateDir, rpc, name, load, CONFIG, PERSONAL_PROFILE, hash, fail } from './common.mjs';
import { loadLocalSetup } from './local-setup.mjs';
import { Registry } from './registry.mjs';
import { Runtime } from './runtime.mjs';
import { PersonalRuntime } from './personal-runtime.mjs';
import { DesktopIndex, desktopPage } from './desktop-index.mjs';
import { cleanupReport, SESSION_GUIDANCE } from './cleanup.mjs';

process.umask(0o077); privateDir(STATE); privateDir(PROFILE_ROOT);
const WEB_PORT = Number(process.env.AGENTIC_BROWSER_WEB_PORT || DEFAULT_WEB_PORT);
const config = load(path.join(CONFIG, 'config.json'), {});
const cleanupMode = process.env.AGENTIC_BROWSER_CLEANUP_MODE ?? 'dry-run';
const personalMode = process.env.AGENTIC_BROWSER_MODE === 'personal';
const sharedProfileOnly = process.env.AGENTIC_BROWSER_SHARED_PROFILE_ONLY === '1';
if (personalMode && !(process.env.AGENTIC_BROWSER_STATE_DIR && process.env.AGENTIC_BROWSER_PROFILE_DIR))
  throw new Error('Set dedicated state and profile directories for the personal browser.');
const viewerUrl = (personalMode ? process.env.AGENTIC_BROWSER_VIEWER_URL : config.viewer_url) || `http://127.0.0.1:${WEB_PORT}/`;
const desktopDisplay = personalMode && process.env.AGENTIC_BROWSER_DESKTOP_DISPLAY;
const desktopUrl = desktopDisplay && new URL(process.env.AGENTIC_BROWSER_DESKTOP_URL).href;
const desktopAuthority = process.env.AGENTIC_BROWSER_DESKTOP_XAUTHORITY;
const pinsFile = process.env.AGENTIC_BROWSER_DESKTOP_PINS;
const desktops = desktopDisplay && pinsFile ? new DesktopIndex({ display: desktopDisplay, authority: desktopAuthority, pinsFile }) : null;
const localSetup = await loadLocalSetup();
const runtimeOptions = { operations: localSetup.operations, desktopProfiles: localSetup.desktopProfiles };
const runtime = personalMode ? new PersonalRuntime(PROFILE_ROOT, {
  ...runtimeOptions, desktopDisplay, desktopAuthority, desktops,
}) : new Runtime(runtimeOptions);
// The operator provides an exact one-task grant only to a separate instance.
// The client must also request the mode. Never activate it on a shared broker.
const publicTask = process.env.AGENTIC_BROWSER_PUBLIC_HTTPS_TASK;
if (publicTask && (personalMode || sharedProfileOnly || !process.env.AGENTIC_BROWSER_STATE_DIR ||
    !process.env.AGENTIC_BROWSER_PROFILE_DIR || !process.env.AGENTIC_BROWSER_WEB_PORT ||
    process.env.AGENTIC_BROWSER_LOCAL_SETUP !== '0'))
  throw new Error('Use dedicated state, profiles, viewer port and no local extensions for public rendering.');
const registry = new Registry({ state: STATE, profileRoot: PROFILE_ROOT, runtime,
  publicTask: publicTask ? JSON.parse(publicTask) : undefined,
  test: process.env.AGENTIC_BROWSER_TEST === '1', cleanupMode, protectedProfiles: config.cleanup_protected_profiles });
const methods = new Set(['acquire','owned_status','heartbeat','pin','unpin','release','handoff','resume','add_origins','tabs','new_tab','close_tab','navigate','snapshot','review_form','screenshot','click','click_at','fill','upload','credential_fill','card_fill','press','select','scroll','downloads','artifact', ...Object.keys(localSetup.operations ?? {})]);
const passive = new Set(['owned_status','heartbeat','tabs','downloads','artifact','pin','unpin','add_origins']);
const personalOperations = new Set();
let openingHandoff;
function existingServices() {
  return (localSetup.externalServices ?? []).map(unit => ({ service: unit, managed_by_helper: false,
    state: spawnSync('systemctl', ['--user','is-active',unit], { encoding:'utf8' }).stdout?.trim() || 'unknown' }));
}
async function dispatch(body) {
  // A distinct wire operation makes new clients fail closed against older brokers.
  if (body.operation === 'acquire_public_web') {
    if (!publicTask || body.navigation !== 'public_https' || body.page_resources !== 'public_https')
      fail('RESOURCE_AUTHORIZATION', 'Public navigation requires both explicit modes and a dedicated broker.');
    body = { ...body, operation: 'acquire' };
  } else if (body.navigation !== undefined) {
    fail('RESOURCE_AUTHORIZATION', 'Use the dedicated public navigation operation.');
  } else if (body.operation === 'acquire_public_https') {
    if (body.page_resources !== 'public_https') fail('RESOURCE_AUTHORIZATION', 'Explicit public HTTPS mode required.');
    body = { ...body, operation: 'acquire' };
  }
  if (body.operation === 'acquire' && body.page_resources !== undefined && !publicTask)
    fail('RESOURCE_AUTHORIZATION', 'A dedicated owner-approved broker is required.');
  if (body.operation === 'acquire_scoped') {
    if (!Array.isArray(body.embedded_origins)) fail('INVALID_ORIGIN', 'Specify embedded_origins for this task.');
    body = { ...body, operation: 'acquire' };
  }
  if (personalMode) return dispatchPersonal(body);
  if (body.operation === 'inventory') { registry.log(null,name(body.client||'local'),'inventory','ok'); return { ...registry.inventory(), existing_services: existingServices(),
    private_viewer: config.viewer_url || `http://127.0.0.1:${WEB_PORT}/`,
    instructions: 'Existing services are inventory only and cannot be acquired, restarted or closed by this helper. Sharing a sign-in is not authority for payments, claims or account changes.' }; }
  if (body.operation === 'cleanup_preview') {
    return { ...cleanupReport(registry.previewCleanup(), 'broker', existingServices()), cleanup_mode: cleanupMode };
  }
  if (sharedProfileOnly && body.operation === 'acquire')
    fail('USE_PERSONAL_PROFILE', 'Acquire the personal profile with your stable thread owner. This broker retains earlier profiles and downloads.');
  if (!methods.has(body.operation)) throw new BrowserError('UNKNOWN_OPERATION','Unsupported operation.');
  const result = body.operation === 'acquire' ? await registry.acquire(body) : await registry.operation(body.operation, body);
  if (body.operation === 'handoff' && result.state === 'user_handoff') {
    const externalViewer = desktopViewer(body.profile);
    if (externalViewer) return { ...result, viewer_url: externalViewer };
  }
  return result;
}

function desktopViewer(profile) {
  if (!runtime.sessions.get(profile)?.desktop) return;
  return localSetup.desktopProfiles?.[profile]?.viewerUrl;
}

function personalRecord(record) {
  const { profile, ...status } = record;
  return { ...status, profile: PERSONAL_PROFILE, session_id: profile,
    ...(record.state === 'user_handoff' && record.browser === 'running' && {
      viewer_url: desktops ? new URL(`desktop/${profile}`, viewerUrl).href
        : desktopUrl || new URL('view/personal/', viewerUrl).href,
    }) };
}

async function dispatchPersonal(body) {
  const { operation, client, owner, ...args } = body;
  if (operation === 'inventory') {
    const profiles = registry.inventory().profiles.filter(p => p.owner).map(personalRecord);
    return { profiles, personal_profile: { profile: PERSONAL_PROFILE, browser: runtime.has(PERSONAL_PROFILE) ? 'running' : 'stopped', task_count: profiles.length, viewer_url: desktops ? viewerUrl : desktopUrl || viewerUrl },
      session_guidance: SESSION_GUIDANCE };
  }
  if (operation === 'cleanup_preview') {
    const profiles = registry.previewCleanup().filter(p => p.state !== 'idle' && p.state !== 'start_failed').map(personalRecord);
    return { ...cleanupReport(profiles, 'personal-broker', []), cleanup_mode: cleanupMode };
  }
  if (!methods.has(operation)) fail('UNKNOWN_OPERATION', 'Unsupported operation.');
  if (args.profile !== PERSONAL_PROFILE) fail('INVALID_NAME', 'Use the personal profile on this broker.');
  name(client);
  if (typeof owner !== 'string' || !owner.trim() || owner.length > 160) fail('INVALID_OWNER', 'Supply the same stable task owner for every personal browser call.');
  const profile = 'personal-' + hash(JSON.stringify([client, owner])).slice(0, 32);
  if (!desktops) {
    const handoff = openingHandoff ?? Object.values(registry.records.profiles)
      .find(p => p.state === 'user_handoff' && runtime.has(p.profile))?.profile;
    if (operation === 'handoff') {
      if ((handoff && handoff !== profile) || personalOperations.size)
        fail('VIEWER_BUSY', 'Wait for the current personal sign-in or browser operation to finish before opening a handoff.');
      openingHandoff = profile;
    } else if (handoff && !passive.has(operation)
      && !(handoff === profile && ['resume','release'].includes(operation))) {
      fail('VIEWER_BUSY', 'Finish the current personal sign-in handoff before continuing browser work.');
    }
  }
  const pending = {};
  if (!passive.has(operation)) personalOperations.add(pending);
  try {
    const result = operation === 'acquire'
      ? await registry.acquire({ ...args, profile, client, owner })
      : await registry.operation(operation, { ...args, profile });
    return result?.profile ? personalRecord(result) : result;
  } finally {
    personalOperations.delete(pending);
    if (operation === 'handoff') openingHandoff = undefined;
  }
}
const api = http.createServer(async (req,res) => {
  res.setHeader('Content-Type','application/json'); res.setHeader('Cache-Control','no-store');
  if (req.method !== 'POST' || req.url !== '/rpc') { res.writeHead(404); return res.end('{}'); }
  let text='';
  try {
    for await (const chunk of req) { text += chunk; if (text.length > 64*1024) throw new BrowserError('TOO_LARGE','Request exceeds limit.'); }
    const result = await dispatch(JSON.parse(text)); res.end(JSON.stringify({ ok:true,result }));
  } catch(e) {
    // Browser/library exceptions may contain secrets in URLs or form values.
    res.end(JSON.stringify({ok:false,error:{code:e instanceof BrowserError?e.code:'OPERATION_FAILED',message:e instanceof BrowserError?e.message:'Browser operation failed. Inspect status and a fresh snapshot before retrying; no raw exception was logged.'}}));
  }
});
if (fs.existsSync(SOCKET)) {
  let live=false; try { await rpc({operation:'inventory'});live=true; } catch(e) { if (e.code !== 'BROKER_UNAVAILABLE') throw e; }
  if(live) throw new Error('Broker already running; refusing a duplicate.');
  if (!fs.lstatSync(SOCKET).isSocket() || fs.statSync(SOCKET).uid !== process.getuid()) throw new Error('Refusing to replace an unexpected socket path.');
  fs.unlinkSync(SOCKET);
}
await new Promise((resolve,reject)=>{api.once('error',reject);api.listen(SOCKET,resolve);});fs.chmodSync(SOCKET,0o600);
const htmlEscape = s => String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function permitted(req) {
  const hosts = new Set([`127.0.0.1:${WEB_PORT}`,`localhost:${WEB_PORT}`]);
  hosts.add(new URL(viewerUrl).host);
  if(!hosts.has(req.headers.host))return false;
  if(req.headers.origin){try {const u=new URL(req.headers.origin);if(!hosts.has(u.host))return false;}catch{return false;}}
  return true;
}
function target(raw) {
  if (desktopUrl) return null;
  const u=new URL(raw,'http://localhost'),match=u.pathname.match(/^\/view\/([a-z][a-z0-9-]{0,47})\/(.*)$/);
  if(!match)return null;
  const s = personalMode ? runtime.viewer(match[1]) : runtime.sessions.get(match[1]);
  if(!s)return null;
  return {profile:match[1],session:s,port:s.ports.novnc,path:'/'+match[2]+u.search};
}
async function serveDesktop(req, res, id) {
  if (req.method === 'POST' && id) {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 256) { res.writeHead(413); return res.end('Request too large'); }
    }
    if (new URLSearchParams(body).get('token') !== desktops.formToken) {
      res.writeHead(403); return res.end('Open the desktop index and try again.');
    }
  } else if (req.method !== 'GET') {
    res.writeHead(405); return res.end('Use the desktop index.');
  }
  const rows = desktops.rows(registry.inventory().profiles);
  const row = rows.find(row => row.id === id || (id && row.taskProfile === id));
  if (id && !row) { res.writeHead(404); return res.end('Desktop is unavailable.'); }
  if (req.method === 'POST') {
    if (!Number.isInteger(row.workspace)) { res.writeHead(409); return res.end('Desktop is stopped.'); }
    await desktops.show(row.workspace);
    registry.noteViewerActivity(row.taskProfile ?? id);
    const destination = new URL(desktopUrl);
    destination.searchParams.set('autoconnect', 'true');
    destination.searchParams.set('resize', 'scale');
    res.writeHead(303, { Location: destination.href });
    return res.end();
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Chromium uses Origin: null for a form submitted from a no-referrer page.
  // Keep the same-origin form's origin and omit the referrer at the VNC route.
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${new URL(desktopUrl).origin}; frame-ancestors 'none'`);
  return res.end(desktopPage(rows, desktops.formToken, config.viewer_url || `http://127.0.0.1:${DEFAULT_WEB_PORT}/`, row));
}
const web=http.createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
  if(!permitted(req)){res.writeHead(403);return res.end('Forbidden');}
  const desktopId = /^\/desktop\/([a-z][a-z0-9-]{0,47})$/.exec(req.url)?.[1];
  if (desktops && (req.url === '/' || desktopId)) {
    void serveDesktop(req, res, desktopId).catch(() => {
      if (!res.headersSent) res.writeHead(503);
      res.end('Desktop is unavailable. Return to the index and try again.');
    });
    return;
  }
  if(req.method!=='GET'){res.writeHead(405);return res.end('Read-only viewer');}
  if (desktopUrl && (req.url === '/' || req.url.startsWith('/view/personal/'))) {
    res.writeHead(302, { Location: desktopUrl });
    return res.end();
  }
  const viewProfile = /^\/view\/([a-z][a-z0-9-]{0,47})\//.exec(req.url)?.[1];
  const externalViewer = viewProfile && desktopViewer(viewProfile);
  if (externalViewer) {
    res.writeHead(302, { Location: externalViewer });
    return res.end();
  }
  if(req.url==='/'){
    const profiles = personalMode ? personalViewerRows() : registry.inventory().profiles;
    const review = new Set(registry.previewCleanup().filter(p => p.state === 'user_handoff' && p.action === 'review').map(p => p.profile));
    const row = p => `<li><b>${htmlEscape(p.profile)}</b>: ${htmlEscape(p.state)} (${htmlEscape(p.browser)}), owner ${htmlEscape(p.owner?.client||'none')} ${p.browser==='running'?`<a href="/view/${p.profile}/vnc.html?autoconnect=1&resize=scale&path=/view/${p.profile}/websockify">Open private browser</a>`:''}${p.pending_user_action?`<p>${htmlEscape(p.pending_user_action)}</p>`:''}${review.has(p.profile)?'<p>Awaiting sign-in for at least 48 hours without a viewer connection. Resume it or ask the owning task to end the handoff.</p>':''}</li>`;
    const active = profiles.filter(p => p.browser === 'running' || p.owner).map(row).join('');
    const stopped = profiles.filter(p => p.browser === 'stopped' && !p.owner);
    const saved = stopped.length ? `<details><summary>Stopped profiles (${stopped.length})</summary><ul>${stopped.map(row).join('')}</ul></details>` : '';
    res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Shared agent browsers</title><style>body{font:18px system-ui;max-width:850px;margin:40px auto;padding:16px}li{margin:20px 0}a{display:inline-block;padding:10px}</style><h1>Shared agent browsers</h1><p>Use the matching task browser to finish sign-in or verification. Never send passwords or codes in chat.</p><ul>${active||'<li>No task browser is active.</li>'}</ul>${saved}<p>Profiles are retained.</p>`);
  }
  let t;try{t=target(req.url);}catch{}
  if(!t){res.writeHead(404);return res.end('Browser is not running.');}
  if(t.path==='/'){
    const profile=req.url.split('/')[2];
    res.writeHead(302,{Location:`/view/${profile}/vnc.html?autoconnect=1&resize=scale&path=/view/${profile}/websockify`});
    return res.end();
  }
  // websockify closes HTTP connections. Reusing a pooled socket races that
  // close and produces alternating ECONNRESET/502 responses, including assets.
  const upstream=http.request({host:'127.0.0.1',port:t.port,path:t.path,method:'GET',agent:false,headers:{...req.headers,host:`127.0.0.1:${t.port}`}},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});
  upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end('Browser unavailable.');});req.pipe(upstream);
});
function personalViewerRows() {
  const profiles = registry.inventory().profiles.filter(p => p.owner);
  return [{
    profile: PERSONAL_PROFILE, browser: runtime.has(PERSONAL_PROFILE) ? 'running' : 'stopped',
    state: profiles.some(p => p.state === 'user_handoff') ? 'user_handoff' : 'shared',
    pending_user_action: profiles.some(p => p.state === 'user_handoff') ? 'Complete the sign-in in the tab selected for you, then return to the requesting chat.' : null,
  }];
}
web.on('upgrade',(req,socket,head)=>{
  if(!permitted(req)){socket.destroy();return;}
  let t;try{t=target(req.url);}catch{}
  if(!t||!t.path.startsWith('/websockify')){socket.destroy();return;}
  // Register the viewer before opening the upstream connection. A cleanup
  // that already claimed this session has removed it from runtime.sessions.
  t.session.viewers++;
  const noteViewer = () => {
    if (personalMode) {
      for (const p of Object.values(registry.records.profiles)) if (p.state === 'user_handoff') registry.noteViewerActivity(p.profile);
    } else registry.noteViewerActivity(t.profile);
  };
  noteViewer();
  const upstream=net.connect(t.port,'127.0.0.1',()=>{
    const headers={...req.headers,host:`127.0.0.1:${t.port}`};
    upstream.write(`GET ${t.path} HTTP/1.1\r\n`+Object.entries(headers).map(([k,v])=>`${k}: ${v}`).join('\r\n')+'\r\n\r\n');
    if(head.length)upstream.write(head);socket.pipe(upstream);upstream.pipe(socket);
  });
  upstream.on('error',()=>socket.destroy());
  upstream.once('close',()=>socket.destroy());
  socket.on('error',()=>upstream.destroy());
  socket.once('close',()=>{
    t.session.viewers--;
    if (runtime.sessions.get(t.profile) === t.session) noteViewer();
    upstream.destroy();
    if (personalMode) void runtime.closeIdle().catch(() => console.error('Could not close the idle personal browser.'));
  });
});
try{await new Promise((resolve,reject)=>{web.once('error',reject);web.listen(WEB_PORT,'127.0.0.1',resolve);});}
catch{api.close();fs.unlinkSync(SOCKET);throw new Error('Private viewer port unavailable; no existing listener was changed.');}
const stopWatchingDesktops = desktops?.watch();
const sweep = cleanupMode === 'apply' ? setInterval(() => {
  void registry.sweep().catch(() => console.error('Browser cleanup failed. Inspect the broker state.'));
}, 30_000) : null;
let closing=false;
async function close() {
  if (closing) return;
  closing = true;
  clearInterval(sweep);
  stopWatchingDesktops?.();
  if (personalMode) await runtime.stop(PERSONAL_PROFILE);
  else await registry.close();
  await desktops?.queue.catch(() => {});
  web.closeAllConnections();
  web.close();
  api.close();
  try { fs.unlinkSync(SOCKET); } catch {}
  process.exit(0);
}
process.on('SIGTERM',()=>void close());process.on('SIGINT',()=>void close());
console.log('Agent browser broker ready (private Unix socket; loopback viewer).');
