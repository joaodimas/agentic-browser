import assert from 'node:assert/strict';
import { test } from 'node:test';
import { safeUrl } from '../src/common.mjs';
import { Runtime } from '../src/runtime.mjs';

const origin = 'https://secure.dc4.pageuppeople.com';
const path = '/apply/1128/aw/applicationForm/viewApplication.asp';

test('PageUp application metadata retains only numeric known application and job selectors', () => {
  for (const branch of ['aw', 'sd']) {
    for (const page of ['viewApplication.asp', 'viewAnswers.asp', 'home.asp']) {
      const base = `${origin}/apply/1128/${branch}/applicationForm/${page}`;
      assert.equal(safeUrl(base + '?lApplicationID=123450&token=SECRET&lJobID=23456789#HIDDEN'),
        base + '?lApplicationID=123450&lJobID=23456789');
    }
  }
  assert.equal(safeUrl(origin + path + '?lapplicationid=123450&ljobid=23456789'),
    origin + path + '?lApplicationID=123450&lJobID=23456789');
});

test('PageUp metadata rejects ambiguous or nonnumeric known selectors', () => {
  for (const query of ['lApplicationID=123450&lApplicationID=123451',
    'lApplicationID=123450&lapplicationid=123451',
    'lApplicationID=123450&lJobID=bad', 'lApplicationID=bad', 'lApplicationID=',
    'lApplicationID=123450%26token%3DSECRET', 'lJobID=23456789&lJobID=23456789']) {
    assert.equal(safeUrl(origin + path + '?' + query), origin + path);
  }
});

test('PageUp selector exception excludes other authorities, paths and userinfo', () => {
  for (const base of [origin.replace('https:', 'http:') + path,
    'https://other.pageuppeople.com' + path,
    origin + path.replace('/apply/1128/', '/other/1128/'),
    origin + path.replace('/aw/', '/other/'),
    origin + path.replace('viewApplication.asp', 'default.asp'),
    origin + path.replace('viewApplication.asp', 'submitConfirm.asp'),
    'https://user:SECRET@secure.dc4.pageuppeople.com' + path,
    'https://@secure.dc4.pageuppeople.com' + path]) {
    const parsed = new URL(base);
    assert.equal(safeUrl(base + '?lApplicationID=123450&token=SECRET#HIDDEN'), parsed.origin + parsed.pathname);
  }
  assert.equal(safeUrl('https://accounts.google.com/challenge?code=SECRET#HIDDEN'), 'https://accounts.google.com/challenge');
});

test('safe PageUp selectors appear consistently in top and approved-frame URL metadata', async () => {
  const raw = origin + path + '?token=SECRET&lApplicationID=123450#HIDDEN';
  const frame = { url: () => raw, evaluate: async () => ({ text: 'View Application', controls: [], embedded_origins: [] }) };
  const page = { url: () => raw, frames: () => [frame] };
  const result = await new Runtime().snapshot({ refs: new Map() }, page, 'tab', { origins: [origin] });
  assert.equal(result.url, origin + path + '?lApplicationID=123450');
  assert.equal(result.frames[0].url, result.url);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  assert.equal(JSON.stringify(result).includes('HIDDEN'), false);
});
