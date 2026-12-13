import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { Runtime } from '../src/runtime.mjs';

test('visible input action labels are exposed while text/password/hidden/editable values stay omitted', async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true,
      ...(fs.existsSync('/usr/bin/google-chrome-stable') ? { executablePath: '/usr/bin/google-chrome-stable' } : {}) });
    const page = await browser.newPage();
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <h1 id="result">Login fixture</h1>
      <input type="BUTTON" value="Login" onclick="document.getElementById('result').textContent='Login clicked'">
      <input type="SuBmIt" value="Continue">
      <input type="RESET" value="Clear">
      <input type="button" value="ARIA-VALUE-SECRET" aria-label="Named action">
      <input type="TEXT" value="TEXT-VALUE-SECRET">
      <input type="PASSWORD" value="PASSWORD-VALUE-SECRET">
      <input value="DEFAULT-TEXT-SECRET">
      <input type="HIDDEN" value="HIDDEN-VALUE-SECRET">
      <input type="button" value="HIDDEN-ACTION-SECRET" style="display:none">
      <input type="button" value="TRANSPARENT-ACTION-SECRET" style="opacity:0">
      <div style="opacity:0"><input type="button" value="TRANSPARENT-PARENT-SECRET"></div>
      <textarea>TEXTAREA-VALUE-SECRET</textarea>
      <div contenteditable="true">EDITABLE-TEXT-SECRET<input type="button" value="EDITABLE-ACTION-SECRET"></div>` }));
    const origin = 'https://bocconi.example.test';
    await page.goto(origin + '/login');
    const runtime = new Runtime();
    const tab = 'input-label-fixture';
    const session = { pages: new Map([[tab, page]]), refs: new Map() };
    const profile = { profile: 'fixture', origins: [origin], downloads: [] };
    runtime.sessions.set(profile.profile, session);
    const snapshot = await runtime.snapshot(session, page, tab, profile);
    const controls = snapshot.frames[0].controls;
    for (const label of ['Login', 'Continue', 'Clear', 'Named action']) {
      assert.ok(controls.find(control => control.tag === 'input' && control.label === label), label);
    }
    for (const secret of ['TEXT-VALUE-SECRET', 'PASSWORD-VALUE-SECRET', 'DEFAULT-TEXT-SECRET',
      'HIDDEN-VALUE-SECRET', 'HIDDEN-ACTION-SECRET', 'TRANSPARENT-ACTION-SECRET',
      'TRANSPARENT-PARENT-SECRET', 'TEXTAREA-VALUE-SECRET',
      'EDITABLE-TEXT-SECRET', 'EDITABLE-ACTION-SECRET', 'ARIA-VALUE-SECRET']) {
      assert.equal(JSON.stringify(snapshot).includes(secret), false, secret);
    }
    const login = controls.find(control => control.label === 'Login');
    await runtime.operation('click', { tab_id: tab, ref: login.ref }, profile);
    assert.equal(await page.locator('#result').innerText(), 'Login clicked');
  } finally {
    if (browser) await browser.close();
  }
});
