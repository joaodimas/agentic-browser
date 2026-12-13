// Real browser test using a localhost fixture and disposable profiles.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BrowserClient } from '../src/client.mjs';
import { rpc } from '../src/common.mjs';
import { chromium } from 'playwright';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-browser-'));
const fixture = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  if (req.url === '/redirect-test') {
    res.writeHead(302, { Location: 'http://localhost:' + fixture.address().port + '/redirect-target' });
    return res.end();
  }
  if (req.url === '/redirect-target') return res.end('Fixture redirect target');
  if (req.url === '/login') res.setHeader('Set-Cookie', 'fixture=signed-in; Max-Age=3600; Path=/; HttpOnly');
  if (req.url === '/popup') return res.end(`<a href="/account" target="_blank" rel="opener">Open account</a>
    <button onclick="window.open('/account?popup=1', '_blank', 'popup,width=600,height=500')">Open account window</button>`);
  res.end(req.headers.cookie?.includes('fixture=signed-in') ? 'Fixture signed in' : 'Fixture login required');
});
await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + fixture.address().port;
const state = path.join(root, 'state'), socket = path.join(state, 'broker.sock');
const display = process.env.PERSONAL_TEST_XFCE_DISPLAY;
const pins = path.join(root, 'pins.json');
const viewer = 'http://127.0.0.1:19820/';
if (display) fs.writeFileSync(pins, JSON.stringify([{ id: 'routine', label: 'Routine work', owner: 'task-b', instances: [] }]));
const daemon = spawn(process.execPath, [path.resolve('src/daemon.mjs')], {
  env: { ...process.env, AGENTIC_BROWSER_MODE: 'personal', AGENTIC_BROWSER_TEST: '1', AGENTIC_BROWSER_LOCAL_SETUP: '0', AGENTIC_BROWSER_STATE_DIR: state,
    AGENTIC_BROWSER_PROFILE_DIR: path.join(root, 'profile'), AGENTIC_BROWSER_WEB_PORT: '19820',
    ...(display && { AGENTIC_BROWSER_DESKTOP_DISPLAY: display, AGENTIC_BROWSER_DESKTOP_PINS: pins,
      AGENTIC_BROWSER_DESKTOP_XAUTHORITY: process.env.XAUTHORITY, AGENTIC_BROWSER_DESKTOP_URL: new URL('vnc.html', viewer).href }) },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const request = body => rpc(body, socket);
const inventory = () => request({ operation: 'inventory' });
const adapter = (client, owner) => new BrowserClient({ client, owner, request, state });
const a = adapter('test-a', 'task-a'), b = adapter('test-b', 'task-b');
const profile = 'personal';
const call = async (client, op, args = {}) => {
  try { return await client.call(op, { profile, ...args }); }
  catch (error) { Object.assign(error, { operation: op, client: client.client }); throw error; }
};
const acquire = client => call(client, 'acquire', { task: `Browser isolation for ${client.client}`, origins: [origin] });
const tabs = async client => (await call(client, 'tabs')).tabs;
async function windowsByPath() {
  const children = fs.readFileSync(`/proc/${daemon.pid}/task/${daemon.pid}/children`, 'utf8').trim().split(/\s+/);
  const ports = children.flatMap(pid => fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
    .filter(setting => setting.startsWith('BROWSER_HOST_CDP_PORT='))
    .map(setting => Number(setting.split('=')[1])));
  assert.equal(ports.length, 1);
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + ports[0]);
  try {
    const windows = [];
    for (const page of browser.contexts()[0].pages()) {
      const cdp = await page.context().newCDPSession(page);
      try { windows.push([new URL(page.url()).pathname, (await cdp.send('Browser.getWindowForTarget')).windowId]); }
      finally { await cdp.detach(); }
    }
    return windows;
  } finally { await browser.close(); }
}
try {
  for (let i = 0; i < 300; i++) {
    try { await inventory(); break; }
    catch (error) { if (i === 299 || daemon.exitCode !== null) throw error; await sleep(100); }
  }
  const [ownerA, ownerB] = await Promise.all([acquire(a), acquire(b)]);
  assert.equal((await inventory()).personal_profile.task_count, 2);
  const [aTab] = await tabs(a), [bTab] = await tabs(b);
  assert.ok(aTab?.tab_id && bTab?.tab_id && aTab.tab_id !== bTab.tab_id);
  await call(a, 'navigate', { tab_id: aTab.tab_id, url: origin + '/login' });
  await call(b, 'navigate', { tab_id: bTab.tab_id, url: origin + '/account' });
  assert.match((await call(b, 'snapshot', { tab_id: bTab.tab_id })).frames[0].text, /Fixture signed in/);
  await assert.rejects(call(b, 'close_tab', { tab_id: aTab.tab_id }), { code: 'TAB_REQUIRED' });
  await assert.rejects(call(b, 'snapshot', { tab_id: aTab.tab_id }), { code: 'TAB_REQUIRED' });
  await assert.rejects(call(a, 'navigate', { tab_id: aTab.tab_id, url: 'https://example.com/' }), { code: 'URL_BLOCKED' });
  const extra = await call(a, 'new_tab', { url: origin + '/popup' });
  const windows = new Map(await windowsByPath());
  assert.equal(windows.get('/login'), windows.get('/popup'));
  assert.notEqual(windows.get('/login'), windows.get('/account'));
  assert.equal((await tabs(a)).length, 2);
  assert.equal((await tabs(b)).length, 1);
  let workspaceForA, windowWorkspaces;
  if (display) {
    const xprop = (...args) => execFileSync('/usr/bin/xprop', args, { encoding: 'utf8', env: { ...process.env, DISPLAY: display } });
    const index = await (await fetch(viewer)).text();
    assert.match(index, /Routine work[\s\S]*Pinned/);
    assert.match(index, /Browser isolation for test-a/);
    assert.doesNotMatch(index, /Browser isolation for test-b/);
    const desktopFor = async sessionId => {
      const route = new URL(`desktop/${sessionId}`, viewer);
      const focused = await (await fetch(route)).text();
      const [, token] = focused.match(/name="token" value="([a-f0-9]+)"/);
      const response = await fetch(route, { method: 'POST', body: new URLSearchParams({ token }), redirect: 'manual' });
      assert.equal(response.status, 303);
      return Number(xprop('-root', '_NET_CURRENT_DESKTOP').split(' = ')[1]);
    };
    const aDesktop = await desktopFor(ownerA.session_id), bDesktop = await desktopFor(ownerB.session_id);
    assert.ok(aDesktop > 1 && bDesktop === 1);
    workspaceForA = aDesktop;
    windowWorkspaces = () => xprop('-root', '_NET_CLIENT_LIST').match(/0x[0-9a-f]+/g)
      .map(id => Number(xprop('-id', id, '_NET_WM_DESKTOP').match(/=\s*(\d+)/)?.[1]));
    const workspaces = windowWorkspaces();
    assert.ok(workspaces.includes(aDesktop) && workspaces.includes(bDesktop),
      `Expected windows on workspaces ${aDesktop} and ${bDesktop}; found ${workspaces.join(', ')}`);
  }
  const button = (await call(a, 'snapshot', { tab_id: extra.tab_id })).frames[0].controls[0];
  await call(a, 'click', { tab_id: extra.tab_id, ref: button.ref });
  for (let i = 0; i < 30 && (await tabs(a)).length < 3; i++) await sleep(50);
  assert.equal((await tabs(a)).length, 3);
  if (display) {
    const controls = (await call(a, 'snapshot', { tab_id: extra.tab_id })).frames[0].controls;
    await call(a, 'click', { tab_id: extra.tab_id, ref: controls[1].ref });
    const windowsOnA = () => windowWorkspaces().filter(index => index === workspaceForA).length;
    for (let i = 0; i < 40 && windowsOnA() !== 2; i++) await sleep(200);
    assert.equal(windowsOnA(), 2, 'The separate popup belongs in its opener’s workspace.');
  }
  const handoff = await call(b, 'handoff', { tab_id: bTab.tab_id });
  assert.match(handoff.viewer_url, display ? /\/desktop\/personal-/ : /\/view\/personal\/$/);
  assert.equal((await fetch(handoff.viewer_url, { redirect: 'manual' })).status, display ? 200 : 302);
  if (display) {
    await call(a, 'navigate', { tab_id: aTab.tab_id, url: origin });
    await call(a, 'handoff', { tab_id: aTab.tab_id });
    await call(a, 'resume');
  } else {
    await assert.rejects(call(a, 'navigate', { tab_id: aTab.tab_id, url: origin }), { code: 'VIEWER_BUSY' });
  }
  await call(b, 'resume');
  await call(a, 'release');
  assert.deepEqual(await tabs(b), [{ tab_id: bTab.tab_id, url: origin + '/account', blocked_navigation_origins: [] }]);
  await call(b, 'release');
  assert.equal((await inventory()).personal_profile.browser, 'stopped');
  const unrestricted = await call(a, 'acquire', { task: 'Check a saved login without an origin list' });
  assert.equal(unrestricted.origins, null);
  const [newTab] = await tabs(a);
  await call(a, 'navigate', { tab_id: newTab.tab_id, url: origin + '/account' });
  assert.match((await call(a, 'snapshot', { tab_id: newTab.tab_id })).frames[0].text, /Fixture signed in/);
  await call(a, 'navigate', { tab_id: newTab.tab_id, url: origin + '/redirect-test' });
  assert.match((await call(a, 'snapshot', { tab_id: newTab.tab_id })).frames[0].text, /Fixture redirect target/);
  await call(a, 'release');
  console.log('PASS: concurrent tasks share cookies, isolate tabs and popups, hand off sign-in, and retain login across browser stop.');
} finally {
  if (daemon.exitCode === null) {
    daemon.kill('SIGTERM');
    await once(daemon, 'exit');
  }
  fixture.close();
  fs.rmSync(root, { recursive: true, force: true });
}
