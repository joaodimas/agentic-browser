import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Runtime } from '../src/runtime.mjs';
import { safeUrl } from '../src/common.mjs';

function frame(url) {
  return {
    url: () => url,
    evaluate: async () => ({ text: 'Sign In', controls: [], embedded_origins: [] }),
  };
}

test('approved frame URLs retain origin/path while excluding userinfo, query and fragment', async () => {
  const origin = 'https://accounts.example.test';
  const raw = 'https://synthetic-user:SYNTHETIC-PASSWORD@accounts.example.test/login-frame?token=SYNTHETIC-TOKEN#SYNTHETIC-FRAGMENT';
  const page = { url: () => origin + '/outer', frames: () => [frame(raw)] };
  const session = { refs: new Map() };
  const result = await new Runtime().snapshot(session, page, 'tab', { origins: [origin] });
  assert.equal(result.frames[0].origin, origin);
  assert.equal(result.frames[0].url, origin + '/login-frame');
  assert.equal(result.frames[0].text, 'Sign In');
  for (const secret of ['synthetic-user', 'SYNTHETIC-PASSWORD', 'SYNTHETIC-TOKEN', 'SYNTHETIC-FRAGMENT'])
    assert.equal(JSON.stringify(result).includes(secret), false);
});

test('frame URL metadata remains limited to already approved origins', async () => {
  const origin = 'https://accounts.example.test';
  const page = {
    url: () => origin + '/outer',
    frames: () => [frame(origin + '/login-frame'), frame('https://other.example.test/private?token=HIDDEN'), frame('invalid-url')],
  };
  const result = await new Runtime().snapshot({ refs: new Map() }, page, 'tab', { origins: [origin] });
  assert.equal(result.frames.length, 1);
  assert.equal(result.frames[0].url, origin + '/login-frame');
  assert.equal(JSON.stringify(result).includes('other.example.test'), false);
  assert.equal(JSON.stringify(result).includes('HIDDEN'), false);
});


test('frame URL metadata uses the exact URL that passed the origin filter', async () => {
  const origin = 'https://accounts.example.test';
  let calls = 0;
  const changing = frame(origin + '/login-frame');
  changing.url = () => ++calls === 1 ? origin + '/login-frame' : 'https://other.example.test/private';
  const page = { url: () => origin + '/outer', frames: () => [changing] };
  const result = await new Runtime().snapshot({ refs: new Map() }, page, 'tab', { origins: [origin] });
  assert.equal(calls, 1);
  assert.equal(result.frames[0].url, origin + '/login-frame');
  assert.equal(JSON.stringify(result).includes('other.example.test'), false);
});

test('Connect confirmation capabilities are redacted from snapshot and tab URLs', async () => {
  const prefix = '/connect/session/confirm/';
  const capability = '00000000-0000-4000-8000-000000000000/' + 'a'.repeat(64);
  for (const origin of ['https://esadefaculty.teamtailor.com', 'https://recruitment.ieseg.fr']) {
    const raw = origin + prefix + capability + '?token=SYNTHETIC-QUERY#SYNTHETIC-FRAGMENT';
    const expected = origin + prefix;
    const page = { url: () => raw, frames: () => [frame(raw)] };
    const runtime = new Runtime();
    const profile = { profile: 'fixture', origins: [origin] };
    const session = { refs: new Map(), pages: new Map([['tab', page]]) };
    runtime.sessions.set(profile.profile, session);

    assert.equal(safeUrl(raw), expected);
    const snapshot = await runtime.snapshot(session, page, 'tab', profile);
    assert.equal(snapshot.url, expected);
    assert.equal(snapshot.frames[0].url, expected);
    const { tabs } = await runtime.operation('tabs', {}, profile);
    assert.equal(tabs[0].url, expected);
    assert.equal(safeUrl(origin + '/connect/login?state=SYNTHETIC'), origin + '/connect/login');
  }
});
