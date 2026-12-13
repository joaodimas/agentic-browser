import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { publicJobMetadata, publicJobDiagnostics } from '../src/public-job-identity.mjs';
import { safeUrl } from '../src/common.mjs';
import { Runtime } from '../src/runtime.mjs';

const origin = 'https://www.higheredjobs.com';
const jobUrl = code => `${origin}/faculty/details.cfm?JobCode=${code}`;
const metadata = code => ({ public_job_identity: `higheredjobs:${code}`, canonical_job_url: jobUrl(code) });

test('public job metadata canonicalizes one numeric ID and fails closed on ambiguous/unsafe routes', () => {
  assert.deepEqual(publicJobMetadata(jobUrl('178123456')), metadata('178123456'));
  for (const accepted of [jobUrl('123')+'&Title=Public%20title&token=SECRET&other=SECRET',
    `${origin}/faculty/details.cfm?jobcode=123`, `${origin}/faculty/details.cfm?%4aobCode=%31%32%33`,
    'https://www.higheredjobs.com:443/faculty/details.cfm?JobCode=123']) {
    assert.deepEqual(publicJobMetadata(accepted),metadata('123'));
    assert.equal(JSON.stringify(publicJobMetadata(accepted)).includes('SECRET'),false);
  }
  for (const unsafe of [
    null, undefined, {}, '', 'about:blank',
    'http://www.higheredjobs.com/faculty/details.cfm?JobCode=178123456',
    'https://higheredjobs.com/faculty/details.cfm?JobCode=178123456',
    'https://www.higheredjobs.com.evil.test/faculty/details.cfm?JobCode=178123456',
    'https://evil.test/www.higheredjobs.com/faculty/details.cfm?JobCode=178123456',
    'https://www.higheredjobs.com@evil.test/faculty/details.cfm?JobCode=178123456',
    'https://user:secret@www.higheredjobs.com/faculty/details.cfm?JobCode=178123456',
    'https://@www.higheredjobs.com/faculty/details.cfm?JobCode=178123456',
    'https://www.higheredjobs.com:8443/faculty/details.cfm?JobCode=178123456',
    'https://%77ww.higheredjobs.com/faculty/details.cfm?JobCode=178123456',
    'https://www.higheredjobs.com./faculty/details.cfm?JobCode=178123456',
    `${origin}/faculty/%64etails.cfm?JobCode=178123456`,
    `${origin}/Faculty/details.cfm?JobCode=178123456`,
    jobUrl(''), jobUrl('123abc'), jobUrl('-123'), jobUrl('1.23'), jobUrl('1234567890123'),
    jobUrl('１２３'), jobUrl('123') + '&JobCode=456',
    jobUrl('123') + '&jobcode=456', jobUrl('123') + '&%4aobCode=456',
    jobUrl('123') + ';token=SECRET', jobUrl('123') + '#SECRET',
    jobUrl('123') + '\n', jobUrl('123') + '\r\n', ' ' + jobUrl('123'),
    'https://jobs.example.test/ad?JobCode=123&token=SECRET',
  ]) assert.deepEqual(publicJobMetadata(unsafe), {}, String(unsafe));
  // The existing general-purpose URL surface stays query/fragment stripped.
  assert.equal(safeUrl(jobUrl('123') + '&token=SECRET#fragment'), `${origin}/faculty/details.cfm`);
  assert.equal(safeUrl('https://other.test/a?token=SECRET#fragment'), 'https://other.test/a');
});

test('public route rejection diagnostics reveal fixed categories only', () => {
  for (const [raw, reason] of [
    [jobUrl('123')+'&JobCode=SECRET','duplicate_jobcode'],
    [jobUrl('SECRET'),'nonnumeric_jobcode'],
    [`${origin}/faculty/details.cfm?unknown=SECRET`,'jobcode_key_mismatch'],
    [`${origin}/faculty/details.cfm`,'missing_query'],
    [jobUrl('123')+'#SECRET','fragment'],
    ['https://user:SECRET@www.higheredjobs.com/faculty/details.cfm?JobCode=123','userinfo'],
    [jobUrl('123')+'\n','noncanonical_literal'],
  ]) {
    assert.deepEqual(publicJobDiagnostics(raw),{public_job_metadata_rejection:reason});
    assert.equal(JSON.stringify(publicJobDiagnostics(raw)).includes('SECRET'), false);
  }
  for (const raw of [jobUrl('123'), 'https://other.test/a?token=SECRET','invalid'])
    assert.deepEqual(publicJobDiagnostics(raw),{});
});

test('rendered100-job inventory exposes safe direct IDs without hidden links or arbitrary queries', async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true,
      ...(fs.existsSync('/usr/bin/google-chrome-stable') ? { executablePath: '/usr/bin/google-chrome-stable' } : {}) });
    const page = await browser.newPage();
    const rows = Array.from({length:100}, (_, i) => `<p><a href="/faculty/details.cfm?${['JobCode','jobcode','%4aobCode'][i%3]}=${178000001 + i}&amp;Title=Public%20title&amp;token=HREF-SECRET">Position ${i + 1}</a></p>`).join('');
    // All network requests are synthetic, including the HTTPS document origin.
    await page.route('**/*', route => route.fulfill({contentType:'text/html', body:route.request().url().startsWith('https://evil.test/') ? '<p>Undeclared frame</p>' : `<!doctype html><title>Job fixture</title>
      ${rows}
      <a style="display:none" href="${jobUrl('999999999')}">Hidden</a>
      <div style="opacity:0"><a href="${jobUrl('777777777')}">Transparent</a></div>
      <div contenteditable="true"><a href="${jobUrl('888888888')}">Draft</a></div>
      <a href="https://www.higheredjobs.com.evil.test/faculty/details.cfm?JobCode=456">Hostile host</a>
      <a href="https://other.test/account?token=OTHER-HREF-SECRET">Other site</a>
      <a href="${jobUrl('123')}&amp;JobCode=456">Duplicate key</a>
      <a href="${jobUrl('123')}&amp;%4aobCode=456">Encoded duplicate key</a>
      <a href="${jobUrl('123')}&amp;jobcode=456">Case duplicate key</a>
      <a href="${jobUrl('not-numeric')}">Non-numeric</a>
      <a href="https://@www.higheredjobs.com/faculty/details.cfm?JobCode=444444444">Empty userinfo</a>
      <a href=" https://@www.higheredjobs.com/faculty/details.cfm?JobCode=444444444">Whitespace userinfo</a>
      <a href="https://user:secret@www.higheredjobs.com/faculty/details.cfm?JobCode=555555555">Userinfo</a>
      <a href="//www.higheredjobs.com/faculty/details.cfm?JobCode=666666666">Network-path reference</a>
      <input value="INPUT-SECRET">
      <iframe src="https://evil.test/frame?token=FRAME-SECRET"></iframe>`}));
    await page.goto(`${origin}/search?token=PAGE-SECRET`);
    const runtime = new Runtime(), tab = 'jobs-fixture';
    const session = {pages:new Map([[tab,page]]), refs:new Map()};
    const profile = {profile:'fixture', origins:[origin], downloads:[]};
    runtime.sessions.set(profile.profile, session);
    const snapshot = await runtime.snapshot(session, page, tab, profile);
    const controls = snapshot.frames[0].controls;
    const jobs = controls.filter(c => c.public_job_identity);
    assert.equal(jobs.length, 100);
    assert.equal(new Set(jobs.map(c => c.public_job_identity)).size, 100);
    assert.deepEqual(jobs.map(c => c.canonical_job_url), Array.from({length:100},(_,i)=>jobUrl(String(178000001+i))));
    assert.equal(snapshot.url, `${origin}/search`);
    assert.equal('canonical_job_url' in snapshot, false);
    for (const label of ['Duplicate key','Encoded duplicate key','Case duplicate key'])
      assert.equal('canonical_job_url' in controls.find(c=>c.label===label),false,label);
    assert.equal(controls.some(c => c.canonical_job_url?.includes('999999999')), false);
    assert.equal(controls.some(c => c.canonical_job_url?.includes('888888888')), false);
    for (const label of ['Transparent','Empty userinfo','Whitespace userinfo','Userinfo','Network-path reference'])
      assert.equal('canonical_job_url' in controls.find(c=>c.label===label), false, label);
    for (const secret of ['HREF-SECRET','OTHER-HREF-SECRET','PAGE-SECRET','INPUT-SECRET','FRAME-SECRET'])
      assert.equal(JSON.stringify(snapshot).includes(secret), false, secret);
    assert.deepEqual(snapshot.frames[0].embedded_origins, ['https://evil.test']);
    assert.equal(snapshot.frames.length, 1, 'Undeclared iframe is not read');

    // The canonical direct URL is navigable with the existing origin boundary.
    await runtime.operation('navigate', {tab_id:tab,url:jobs[0].canonical_job_url}, profile);
    const detail = await runtime.snapshot(session,page,tab,profile);
    assert.equal(detail.public_job_identity, 'higheredjobs:178000001');
    assert.equal(detail.canonical_job_url, jobUrl('178000001'));
    assert.equal(detail.url, `${origin}/faculty/details.cfm`);
    const tabs = await runtime.operation('tabs', {}, profile);
    assert.deepEqual(tabs.tabs[0], {tab_id:tab,url:`${origin}/faculty/details.cfm`,blocked_navigation_origins:[],...metadata('178000001')});
    await assert.rejects(runtime.operation('navigate',{tab_id:tab,url:'https://evil.test/ad'},profile),{code:'URL_BLOCKED'});
    await runtime.operation('navigate',{tab_id:tab,url:jobUrl('123')+'&token=PRIVATE-QUERY'},profile);
    const extraDetail = await runtime.snapshot(session,page,tab,profile);
    assert.equal(extraDetail.public_job_identity, 'higheredjobs:123');
    assert.equal(extraDetail.canonical_job_url, jobUrl('123'));
    assert.equal(JSON.stringify(extraDetail).includes('PRIVATE-QUERY'), false);
    assert.equal((await runtime.operation('tabs',{},profile)).tabs[0].canonical_job_url,jobUrl('123'));
  } finally { await browser?.close(); }
});
