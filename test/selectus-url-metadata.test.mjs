import assert from 'node:assert/strict';
import { test } from 'node:test';
import { safeUrl } from '../src/common.mjs';
import { Runtime } from '../src/runtime.mjs';

const origin = 'https://www.facultyhiring.oec.uzh.ch';
const nonce = 'synthetic_csrf_nonce';

test('verified Selectus auth metadata removes state-bearing paths and queries', () => {
  for (const path of [`/auth/${nonce}/Position/12345678`, `/auth/${nonce}`, '/auth/Apply/0/Position/12345678/Step/6']) {
    assert.equal(safeUrl(origin + path + '?token=SYNTHETIC-TOKEN#FRAGMENT'), origin + '/auth/');
  }
  assert.equal(safeUrl(origin + '/position/12345678?token=SYNTHETIC-TOKEN'), origin + '/position/12345678');
  assert.equal(safeUrl('https://other.test/auth/fixed/path?token=SYNTHETIC-TOKEN'), 'https://other.test/auth/fixed/path');
});

test('Selectus state path is absent from top and approved-frame URL metadata', async () => {
  const raw = origin + '/auth/' + nonce + '/Position/12345678?token=SYNTHETIC-TOKEN';
  const frame = { url: () => raw, evaluate: async () => ({ text: 'Faculty positions', controls: [], embedded_origins: [] }) };
  const page = { url: () => raw, frames: () => [frame] };
  const result = await new Runtime().snapshot({ refs: new Map() }, page, 'tab', { origins: [origin] });
  assert.equal(result.url, origin + '/auth/');
  assert.equal(result.frames[0].url, result.url);
  assert.equal(JSON.stringify(result).includes(nonce), false);
  assert.equal(JSON.stringify(result).includes('SYNTHETIC-TOKEN'), false);
});


test('verified OpenOLAT resend-state paths collapse in top, frame and tab metadata for both institutions', async () => {
  for (const provider of ['https://facultyrecruiting.epfl.ch', origin]) {
    const encodedPath = '/dmz/1%3A1%3A12345%3A1%3A0%3Aofo_%3Afid/';
    const raw = provider + encodedPath + '?state=SYNTHETIC-QUERY#SYNTHETIC-FRAGMENT';
    const runtime = new Runtime();
    const frame = { url: () => raw, evaluate: async () => ({
      text: 'Login - Validation', controls: [], embedded_origins: [],
    }) };
    const page = { url: () => raw, frames: () => [frame] };
    const profile = { profile: 'fixture', origins: [provider] };
    const session = { pages: new Map([['tab', page]]), refs: new Map() };
    runtime.sessions.set(profile.profile, session);
    const snapshot = await runtime.snapshot(session, page, 'tab', profile);
    const tabs = await runtime.operation('tabs', {}, profile);
    assert.equal(snapshot.url, provider + '/dmz/');
    assert.equal(snapshot.frames[0].url, provider + '/dmz/');
    assert.equal(tabs.tabs[0].url, provider + '/dmz/');
    for (const state of [encodedPath, '12345', 'SYNTHETIC-QUERY', 'SYNTHETIC-FRAGMENT']) {
      assert.equal(JSON.stringify({ snapshot, tabs }).includes(state), false);
    }
    assert.equal(safeUrl(provider + '/dmz/unverified/'), provider + '/dmz/unverified/');
  }
});


test('EPFL authentication state paths share top, frame and tab redaction with Zurich', async () => {
  const provider = 'https://facultyrecruiting.epfl.ch';
  const raw = provider + '/auth/synthetic-authentication-state/other?state=SYNTHETIC-QUERY#SYNTHETIC-FRAGMENT';
  const runtime = new Runtime();
  const frame = { url: () => raw, evaluate: async () => ({
    text: 'Authentication', controls: [], embedded_origins: [],
  }) };
  const page = { url: () => raw, frames: () => [frame] };
  const profile = { profile: 'fixture', origins: [provider] };
  const session = { pages: new Map([['tab', page]]), refs: new Map() };
  runtime.sessions.set(profile.profile, session);
  const snapshot = await runtime.snapshot(session, page, 'tab', profile);
  const tabs = await runtime.operation('tabs', {}, profile);
  assert.equal(snapshot.url, provider + '/auth/');
  assert.equal(snapshot.frames[0].url, provider + '/auth/');
  assert.equal(tabs.tabs[0].url, provider + '/auth/');
  for (const state of ['synthetic-authentication-state', 'SYNTHETIC-QUERY', 'SYNTHETIC-FRAGMENT']) {
    assert.equal(JSON.stringify({ snapshot, tabs }).includes(state), false);
  }
});
