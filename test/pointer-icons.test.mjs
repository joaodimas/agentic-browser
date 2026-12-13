import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { Runtime } from '../src/runtime.mjs';

test('pointer SVG/font/span picker refs preserve visible row context and normal click boundaries', async () => {
  const fixture = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><title>Picker fixture</title>
      <style>.font-add{display:inline-block;width:18px;height:18px;cursor:pointer}.font-add::before{content:'+'}</style>
      <table><tr><td><span style="cursor:pointer" onclick="document.getElementById('result').textContent='Author added'">
        <svg width="18" height="18" viewBox="0 0 18 18"><path d="M0 9H18M9 0V18" stroke="blue"/></svg>
      </span></td><td>Y. Eddie Lu</td><td>Washington University
        <input value="INPUT-VALUE-SECRET"><span style="display:none">HIDDEN-CONTEXT-SECRET</span></td></tr></table>
      <p id="result">Not added</p>
      <table><tr><td><i class="font-add" onclick="document.getElementById('result').textContent='Institution selected'"></i></td><td>CSS font institution</td></tr>
      <tr><td><span style="display:inline-block;width:18px;height:18px;cursor:pointer" onclick="document.getElementById('result').textContent='Span author added'">+</span></td><td>Span author</td></tr>
      <tr><td><span style="display:inline-block;width:100px;height:18px;cursor:pointer">Oversized wrapper</span></td></tr></table>
      <svg width="18" height="18" aria-label="Static decoration"><circle r="8" cx="9" cy="9"/></svg>
      <svg width="18" height="18" style="cursor:pointer;display:none" aria-label="Hidden icon"></svg>
      <span style="opacity:0"><svg width="18" height="18" style="cursor:pointer" aria-label="Transparent icon"></svg></span>
      <svg width="18" height="18" style="cursor:pointer;pointer-events:none" aria-label="Inactive icon"></svg>
      <i class="font-add" style="display:none" aria-label="Hidden font icon"></i>
      <span style="display:none;cursor:pointer" aria-label="Hidden span icon">+</span>
      <button aria-label="Existing semantic button"><svg width="18" height="18" style="cursor:pointer"></svg></button>
      <div contenteditable="true">EDITABLE-CONTEXT-SECRET<svg width="18" height="18" style="cursor:pointer"></svg></div>
      <div id="shadow-host"></div><script>
        const root=document.getElementById('shadow-host').attachShadow({mode:'open'});
        root.innerHTML='<div role="row">Shadow institution <svg width="18" height="18" style="cursor:pointer" onclick="this.parentElement.append(\\\' selected\\\')"><circle cx="9" cy="9" r="8"/></svg></div>';
      </script>`);
  });
  let browser;
  try {
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${fixture.address().port}`;
    browser = await chromium.launch({ headless: true,
      ...(fs.existsSync('/usr/bin/google-chrome-stable') ? { executablePath: '/usr/bin/google-chrome-stable' } : {}) });
    const page = await browser.newPage();
    await page.goto(origin);
    const runtime = new Runtime(), tab = 'picker-fixture';
    const session = { pages: new Map([[tab, page]]), refs: new Map() };
    const profile = { profile: 'fixture', origins: [origin], downloads: [] };
    runtime.sessions.set(profile.profile, session);
    let snapshot = await runtime.snapshot(session, page, tab, profile);
    const controls = snapshot.frames[0].controls;
    const icons = controls.filter(c => c.label.includes(' in row: '));
    assert.equal(icons.length, 4, 'Only visible pointer icons outside semantic/editable controls qualify');
    const author = icons.find(c => c.label.includes('Y. Eddie Lu'));
    const institution = icons.find(c => c.label.includes('Shadow institution'));
    assert.ok(author, 'Author plus icon must receive a contextual fresh ref');
    assert.match(author.label, /Washington University/);
    assert.ok(institution, 'Open-shadow-root pointer icons are included');
    assert.ok(icons.some(c => c.tag === 'i' && c.label.includes('CSS font institution')));
    assert.ok(icons.some(c => c.tag === 'span' && c.label.includes('Span author')));
    assert.equal(icons.some(c => c.label.includes('Oversized wrapper')), false);
    assert.equal(controls.filter(c => c.label === 'Existing semantic button').length, 1);
    for (const secret of ['INPUT-VALUE-SECRET', 'HIDDEN-CONTEXT-SECRET', 'EDITABLE-CONTEXT-SECRET'])
      assert.equal(JSON.stringify(snapshot).includes(secret), false, secret);
    await runtime.operation('click', { tab_id: tab, ref: author.ref }, profile);
    snapshot = await runtime.snapshot(session, page, tab, profile);
    assert.match(snapshot.frames[0].text, /Author added/);
    await assert.rejects(runtime.operation('click', { tab_id: tab, ref: author.ref }, profile), { code: 'STALE_REF' });
    const font = snapshot.frames[0].controls.find(c => c.tag === 'i' && c.label.includes('CSS font institution'));
    await runtime.operation('click', { tab_id: tab, ref: font.ref }, profile);
    snapshot = await runtime.snapshot(session, page, tab, profile);
    assert.match(snapshot.frames[0].text, /Institution selected/);
    const span = snapshot.frames[0].controls.find(c => c.tag === 'span' && c.label.includes('Span author'));
    await runtime.operation('click', { tab_id: tab, ref: span.ref }, profile);
    snapshot = await runtime.snapshot(session, page, tab, profile);
    assert.match(snapshot.frames[0].text, /Span author added/);
    const shadow = snapshot.frames[0].controls.find(c => c.tag === 'svg' && c.label.includes('Shadow institution'));
    await runtime.operation('click', { tab_id: tab, ref: shadow.ref }, profile);
    snapshot = await runtime.snapshot(session, page, tab, profile);
    assert.match(snapshot.frames[0].text, /Shadow institution\nselected/);
  } finally {
    await browser?.close();
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
  }
});
