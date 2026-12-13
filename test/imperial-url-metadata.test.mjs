import assert from 'node:assert/strict';
import { test } from 'node:test';
import { safeUrl } from '../src/common.mjs';
import { Runtime } from '../src/runtime.mjs';

const origin = 'https://oauth2.shared.lumessetalentlink.com';
const privatePath = 'synthetic-identity-capability';
const raw = origin + '/link/' + privatePath + '?state=synthetic-query#synthetic-fragment';

test('OAuth identity link metadata collapses private path, query and fragment on the verified host', () => {
  assert.equal(safeUrl(raw), origin + '/link/');
  assert.equal(safeUrl(origin + '/link/nested/' + privatePath), origin + '/link/');
  assert.equal(safeUrl('https://other.test/link/public?query=value'), 'https://other.test/link/public');
  assert.equal(safeUrl(origin + '/public?query=value'), origin + '/public');
});

test('OAuth capabilities are absent from top-level, frame and tab URL metadata', async () => {
  const runtime = new Runtime();
  const frame = { url: () => raw, evaluate: async () => ({
    text: 'Sign in', controls: [], embedded_origins: [],
  }) };
  const page = { url: () => raw, frames: () => [frame] };
  const profile = { profile: 'fixture', origins: [origin] };
  const session = { pages: new Map([['tab', page]]), refs: new Map() };
  runtime.sessions.set(profile.profile, session);
  const snapshot = await runtime.snapshot(session, page, 'tab', profile);
  const tabs = await runtime.operation('tabs', {}, profile);
  assert.equal(snapshot.url, origin + '/link/');
  assert.equal(snapshot.frames[0].url, origin + '/link/');
  assert.equal(tabs.tabs[0].url, origin + '/link/');
  for (const secret of [privatePath, 'synthetic-query', 'synthetic-fragment']) {
    assert.equal(JSON.stringify({ snapshot, tabs }).includes(secret), false);
  }
});
