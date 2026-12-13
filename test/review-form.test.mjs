import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { Runtime } from '../src/runtime.mjs';
import { isApplicationReviewUrl, readApplicationForm } from '../src/review-form.mjs';

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true,
    ...(fs.existsSync('/usr/bin/google-chrome-stable') ? { executablePath: '/usr/bin/google-chrome-stable' } : {}) });
});
after(async () => { await browser?.close(); });

async function fixture(body, url = 'https://jobs.lse.ac.uk/App/Application123456/section1') {
  const context = await browser.newContext();
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><h1>Submitted application</h1>${body}` }));
  const page = await context.newPage();
  await page.goto(url);
  const runtime = new Runtime(), tab = 'review-fixture';
  const session = { pages: new Map([[tab, page]]), refs: new Map() };
  const profile = { profile: 'fixture', origins: [new URL(url).origin], downloads: [] };
  runtime.sessions.set(profile.profile, session);
  const snapshot = () => runtime.snapshot(session, page, tab, profile);
  const read = field_refs => runtime.operation('review_form', { tab_id: tab, field_refs }, profile);
  return { context, page, runtime, session, profile, tab, snapshot, read };
}

test('saved form review permits only exact supported job application routes', () => {
  for (const url of [
    'https://jobs.lse.ac.uk/App/Application123/section4',
    'https://dossier.interfolio.com/facultysearch/applications/123456?section=docs',
    'https://dossier.ap1.interfolio.com/facultysearch/applications/123',
    'https://econjobmarket.org/applications/123456/show',
    'https://academicjobsonline.org/ajo?view-1234-567890',
    'https://academicjobsonline.org/ajo?apply-32569',
  ]) assert.equal(isApplicationReviewUrl(url), true, url);
  for (const url of [
    'http://jobs.lse.ac.uk/App/Application123/section4',
    'https://jobs.lse.ac.uk.evil.example/App/Application123/section4',
    'https://jobs.lse.ac.uk/App/Application123/section4/login',
    'https://jobs.lse.ac.uk/App/Application123/section4?token=SECRET',
    'https://jobs.lse.ac.uk/App/Application123/section4?unexpected=SECRET',
    'https://user:SECRET@jobs.lse.ac.uk/App/Application123/section4',
    'https://econjobmarket.org/login',
    'https://econjobmarket.org/applicants/79710',
    'https://academicjobsonline.org/ajo',
    'https://academicjobsonline.org/ajo/login/ja',
    'https://academicjobsonline.org/ajo?view-1234-567890&password=SECRET',
    'https://dossier.interfolio.com/facultysearch/applications/123#token=SECRET',
    'https://dossier.interfolio.com/facultysearch/applications/123?section=docs&section=auth',
    'https://dossier.interfolio.com/facultysearch/applications/123?section=docs&jwt=SECRET',
  ]) assert.equal(isApplicationReviewUrl(url), false, url);
});

test('explicit fresh field refs read ordinary saved answers without changing or submitting them', async () => {
  const f = await fixture(`<form onsubmit="event.preventDefault();document.body.dataset.submitted='yes'">
    <label>Name<input name="name" value="Example Candidate"></label>
    <label>Email<input type="email" value="candidate@example.test"></label>
    <label>Phone<input type="tel" value="+1 202 555 0142"></label>
    <label>Website<input type="url" value="https://candidate.example.test"></label>
    <label>Statement<textarea disabled>Saved mentoring statement.</textarea></label>
    <label>Degree<select><option value="ba">Bachelor</option><option value="phd" selected>PhD</option></select></label>
    <label>Permission<input type="checkbox" checked></label><button>Submit</button></form>
    <script>window.inputs=0;document.addEventListener('input',()=>window.inputs++);</script>`);
  try {
    const snap = await f.snapshot(), controls = snap.frames[0].controls;
    assert.equal(JSON.stringify(snap).includes('Saved mentoring statement.'), false);
    const refs = controls.filter(control => ['input', 'select', 'textarea'].includes(control.tag)).map(control => control.ref);
    const result = await f.read(refs);
    assert.equal(result.changed, false);
    assert.equal(result.fields.find(field => field.label === 'Name').value, 'Example Candidate');
    assert.equal(result.fields.find(field => field.label === 'Statement').value, 'Saved mentoring statement.');
    assert.deepEqual(result.fields.find(field => field.label.startsWith('Degree')).selected_options, [{ label: 'PhD', value: 'phd' }]);
    assert.equal(result.fields.find(field => field.label === 'Permission').checked, true);
    assert.equal(await f.page.evaluate(() => window.inputs), 0);
    assert.equal(await f.page.getAttribute('body', 'data-submitted'), null);
  } finally { await f.context.close(); }
});

test('sensitive identifiers are excluded while ordinary application answers remain readable', async () => {
  const f = await fixture(`<label>Name<input value="Candidate"></label>
    <label>SSN<input value="SSN-SYNTHETIC-SECRET"></label>
    <label>Bank account number<input value="ACCOUNT-SYNTHETIC-SECRET"></label>
    <label>Passport number<input value="PASSPORT-SYNTHETIC-SECRET"></label>
    <label>Recovery key<textarea>RECOVERY-SYNTHETIC-SECRET</textarea></label>
    <label>CSRF<input value="CSRF-SYNTHETIC-SECRET"></label>`);
  try {
    const snap = await f.snapshot();
    const result = await f.read(snap.frames[0].controls.filter(control => ['input', 'textarea'].includes(control.tag)).map(control => control.ref));
    assert.equal(result.fields[0].value, 'Candidate');
    assert.equal(result.fields.slice(1).every(field => field.status === 'excluded' && field.reason === 'sensitive_field'), true);
    assert.equal(JSON.stringify(result).includes('SYNTHETIC-SECRET'), false);
  } finally { await f.context.close(); }
});

test('visible password and one-time-code forms reject the entire review operation', async () => {
  for (const auth of ['<input type="password" value="PASSWORD-SYNTHETIC-SECRET">',
    '<input autocomplete="one-time-code" value="OTP-SYNTHETIC-SECRET">', '<h2>Verify your identity</h2>',
    '<h2>Confirm your identity</h2><label>Code<input value="INLINE-OTP-SECRET"></label>',
    '<h2>Enter your code</h2><label>Code<input value="INLINE-OTP-SECRET"></label>']) {
    const f = await fixture(`<label>Name<input value="Candidate"></label>${auth}`);
    try {
      const snap = await f.snapshot(), name = snap.frames[0].controls.find(control => control.label === 'Name');
      await assert.rejects(f.read([name.ref]), { code: 'REVIEW_AUTH_CONTEXT' });
    } finally { await f.context.close(); }
  }
});

test('generic code-only controls stay excluded while Postal Code and ZIP remain ordinary answers', async () => {
  const f = await fixture('<label>Code<input name="code" value="INLINE-OTP-SECRET"></label>'
    + '<label>PIN<input value="INLINE-PIN-SECRET"></label>'
    + '<label>Postal Code<input name="code" value="12345"></label>'
    + '<label>ZIP<input value="12345"></label>');
  try {
    const snap = await f.snapshot();
    const result = await f.read(snap.frames[0].controls.filter(control => control.tag === 'input').map(control => control.ref));
    assert.equal(result.fields[0].reason, 'sensitive_field');
    assert.equal(result.fields[1].reason, 'sensitive_field');
    assert.equal(result.fields.find(field => field.label === 'Postal Code').value, '12345');
    assert.equal(result.fields.find(field => field.label === 'ZIP').value, '12345');
    assert.equal(JSON.stringify(result).includes('INLINE-OTP-SECRET'), false);
    assert.equal(JSON.stringify(result).includes('INLINE-PIN-SECRET'), false);
  } finally { await f.context.close(); }
});

test('login and unknown origins never expose saved values through this operation', async () => {
  for (const url of ['https://econjobmarket.org/login', 'https://unverified.example.test/application/review']) {
    const f = await fixture('<label>Name<input value="UNVERIFIED-SAVED-VALUE"></label>', url);
    try {
      const snap = await f.snapshot();
      await assert.rejects(f.read([snap.frames[0].controls.find(control => control.label === 'Name').ref]), { code: 'REVIEW_ROUTE' });
    } finally { await f.context.close(); }
  }
});

test('hidden and transparent values are excluded, stale refs and duplicate refs fail', async () => {
  const f = await fixture('<label>Name<input value="Candidate"></label><input type="hidden" value="HIDDEN-SECRET"><label style="opacity:0">Hidden<input value="TRANSPARENT-SECRET"></label>');
  try {
    let snap = await f.snapshot(), first = snap.frames[0].controls.find(control => control.label === 'Name').ref;
    assert.equal(snap.frames[0].controls.some(control => control.type === 'hidden'), false);
    const hidden = snap.frames[0].controls.find(control => control.label === 'Hidden');
    if (hidden) assert.equal((await f.read([hidden.ref])).fields[0].reason, 'not_visible');
    await assert.rejects(f.read([first, first]), { code: 'REVIEW_REFS' });
    snap = await f.snapshot();
    await assert.rejects(f.read([first]), { code: 'STALE_REF' });
    await assert.rejects(f.read([]), { code: 'REVIEW_REFS' });
    await assert.rejects(f.read(Array.from({ length: 101 }, (_, i) => String(i))), { code: 'REVIEW_REFS' });
  } finally { await f.context.close(); }
});

test('tokens, private URL capabilities, SSNs and plausible card numbers in ordinary text stay excluded', async () => {
  const values = ['Bearer SYNTHETIC-CREDENTIAL-01234567890', '123-45-6789', '4111 1111 1111 1111',
    'https://example.test/reset?token=PRIVATE-SECRET', 'https://example.test/refereedashboard/CAPABILITY',
    'https://example.test/page?%74oken=PRIVATE-SECRET',
    'https://example.test/page#PRIVATE-SECRET'];
  const f = await fixture(values.map((value, i) => `<label>Ordinary ${i}<textarea>${value}</textarea></label>`).join(''));
  try {
    const snap = await f.snapshot();
    const result = await f.read(snap.frames[0].controls.filter(control => control.tag === 'textarea').map(control => control.ref));
    assert.equal(result.fields.every(field => field.status === 'excluded'), true);
    for (const value of values) assert.equal(JSON.stringify(result).includes(value), false);
  } finally { await f.context.close(); }
});

test('navigation during an awaited field read rejects the complete result', async () => {
  const f = await fixture('<label>Name<input value="Candidate"></label>');
  try {
    const snap = await f.snapshot(), ref = snap.frames[0].controls.find(control => control.label === 'Name').ref;
    const original = f.session.refs.get(f.tab).get(ref);
    const changing = { ...original, locator: { isVisible: () => original.locator.isVisible(),
      getAttribute: name => original.locator.getAttribute(name), evaluate: async (...args) => {
        const result = await original.locator.evaluate(...args);
        await f.page.goto('https://jobs.lse.ac.uk/App/Application123456/section2');
        return result;
      } } };
    await assert.rejects(readApplicationForm({ page: f.page, refs: new Map([[ref, changing]]), fieldRefs: [ref], origins: f.profile.origins }), { code: 'REVIEW_NAVIGATION' });
  } finally { await f.context.close(); }
});

test('a ref from another application URL is refused even if its element remains visible', async () => {
  const f = await fixture('<label>Name<input value="Candidate"></label>');
  try {
    const snap = await f.snapshot(), ref = snap.frames[0].controls.find(control => control.label === 'Name').ref;
    const original = f.session.refs.get(f.tab).get(ref);
    const stale = { ...original, snapshotPageUrl: 'https://jobs.lse.ac.uk/App/Application999/section1' };
    await assert.rejects(readApplicationForm({ page: f.page, refs: new Map([[ref, stale]]), fieldRefs: [ref], origins: f.profile.origins }), { code: 'STALE_REF' });
  } finally { await f.context.close(); }
});

test('an authentication iframe cannot use a permitted top-level review route', async () => {
  const f = await fixture('<iframe src="/login"></iframe>');
  try {
    await f.page.route('**/login', route => route.fulfill({ contentType: 'text/html', body: '<label>Name<input value="CHILD-LOGIN-SECRET"></label>' }));
    await f.page.reload();
    await f.page.frameLocator('iframe').getByLabel('Name').waitFor();
    const snap = await f.snapshot(), ref = snap.frames.flatMap(frame => frame.controls).find(control => control.label === 'Name').ref;
    await assert.rejects(f.read([ref]), { code: 'REVIEW_ROUTE' });
  } finally { await f.context.close(); }
});

test('open-shadow saved fields work and submit/file controls remain unreadable', async () => {
  const f = await fixture(`<div id="host"></div><script>
    const root=document.getElementById('host').attachShadow({mode:'open'});
    root.innerHTML='<label>Degree<input value="PhD Finance"></label><button>Submit</button><input type="file" aria-label="Attachment">';
    </script>`);
  try {
    const snap = await f.snapshot(), controls = snap.frames[0].controls;
    const result = await f.read(controls.filter(control => ['Degree', 'Submit', 'Attachment'].includes(control.label)).map(control => control.ref));
    assert.equal(result.fields.find(field => field.label === 'Degree').value, 'PhD Finance');
    assert.equal(result.fields.filter(field => field.status === 'excluded').length, 2);
  } finally { await f.context.close(); }
});
