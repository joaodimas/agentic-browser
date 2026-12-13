import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { publicJobMetadata } from '../src/public-job-identity.mjs';
import { Runtime } from '../src/runtime.mjs';

const examples = [
  ['chronicle','12345678','https://jobs.chronicle.com/job/12345678/assistant-professor-example-department/'],
  ['insidehighered','2345678','https://careers.insidehighered.com/job/2345678/assistant-professor-example/'],
  ['joe','2026-02_123456789','https://www.aeaweb.org/joe/listing.php?JOE_ID=2026-02_123456789'],
];

test('observed public board routes retain fixed canonical identities and discard unrelated queries', () => {
  for (const [source,id,url] of examples) {
    const input = url + (url.includes('?') ? '&' : '?') + 'token=SECRET&tracking=PRIVATE';
    assert.deepEqual(publicJobMetadata(input),{public_job_identity:`${source}:${id}`,canonical_job_url:url});
    assert.equal(JSON.stringify(publicJobMetadata(input)).includes('SECRET'),false);
    assert.equal(JSON.stringify(publicJobMetadata(input)).includes('PRIVATE'),false);
  }
  const encoded = 'https://www.aeaweb.org/joe/listing.php?%4aOE_ID=2026-02_123456789&other=SECRET';
  assert.equal(publicJobMetadata(encoded).public_job_identity,'joe:2026-02_123456789');
  assert.equal(publicJobMetadata('https://jobs.chronicle.com/job/12345678/Public--Finance-Role-/').public_job_identity,'chronicle:12345678');
  for (const id of ['38045749','392137'])
    assert.equal(publicJobMetadata(`https://jobs.chronicle.com/job/${id}/-pool-instructional-assistant-1-accounting/`).public_job_identity,`chronicle:${id}`);
  assert.equal(publicJobMetadata('https://careers.insidehighered.com/job/3456789/part-time-lecturer-pool_example-program/').public_job_identity,'insidehighered:3456789');
});

test('public board routes reject ambiguous IDs, userinfo, hostile authorities and private/non-job paths', () => {
  for (const [, ,url] of examples) {
    const parsed = new URL(url);
    for (const authority of [parsed.hostname+'.evil.test','user:SECRET@'+parsed.hostname,'@'+parsed.hostname,parsed.hostname+':8443'])
      assert.deepEqual(publicJobMetadata(url.replace(parsed.host,authority)),{});
    assert.deepEqual(publicJobMetadata(url.replace('https:','http:')),{});
    if (parsed.hostname === 'www.aeaweb.org') assert.deepEqual(publicJobMetadata(url+'#PRIVATE'),{});
    else assert.equal(publicJobMetadata(url+'#PRIVATE').canonical_job_url,url);
  }
  for (const raw of [
    'https://www.aeaweb.org/joe/listing.php?JOE_ID=123456789',
    'https://www.aeaweb.org/joe/listing.php?JOE_ID=2026-03_123456789',
    'https://www.aeaweb.org/joe/listing.php?JOE_ID=2026-02_PRIVATE',
    examples[2][2]+'&joe_id=2026-02_111477856',
    examples[2][2]+'&%4aOE_ID=2026-02_123456789',
    'https://www.aeaweb.org/joe/account.php?JOE_ID=2026-02_123456789',
    'https://jobs.chronicle.com/job/PRIVATE/title/',
    'https://jobs.chronicle.com/job/12345678/title/extra/',
    'https://jobs.chronicle.com/account/12345678/title/',
    'https://jobs.chronicle.com/job/12345678/--pool-private/',
    'https://jobs.chronicle.com/job/12345678/-/',
    'https://careers.insidehighered.com/job/2345678/%2fPRIVATE/',
    'https://careers.insidehighered.com/job/2345678/'+ 'a'.repeat(201)+'/',
    'https://other.test/job/2345678/public-title/?token=PRIVATE',
  ]) assert.deepEqual(publicJobMetadata(raw),{},raw);
});

test('300 rendered board anchors retain distinct IDs and direct navigation without query disclosure', async () => {
  let browser;
  try {
    browser=await chromium.launch({headless:true,
      ...(fs.existsSync('/usr/bin/google-chrome-stable')?{executablePath:'/usr/bin/google-chrome-stable'}:{})});
    const page=await browser.newPage();
    const rows=Array.from({length:100},(_,i)=>[
      `<a href="\n\t //jobs.chronicle.com/job/${38047001+i}/${i===0?'-pool-instructional-assistant-1-accounting':'public-finance-role'}/?token=PATH-SECRET#FRAGMENT-SECRET \r\n">Chronicle ${i}</a>`,
      `<a href="\n\t https://careers.insidehighered.com/job/${2345601+i}/public-finance_course-role/?tracking=PATH-SECRET#FRAGMENT-SECRET \n">IHE ${i}</a>`,
      `<a href="https://www.aeaweb.org/joe/listing.php?JOE_ID=2026-02_${123456701+i}&amp;token=QUERY-SECRET">JOE ${i}</a>`,
    ].map(s=>`<p>${s}</p>`).join('')).join('');
    await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:`<!doctype html><title>Public board fixture</title>${rows}
      <a style="display:none" href="${examples[0][2]}">Hidden</a>
      <div contenteditable="true"><a href="${examples[1][2]}">Editable</a></div>
      <a href=" https://@www.aeaweb.org/joe/listing.php?JOE_ID=2026-02_123456789">Empty userinfo</a>
      <a href="//user:PRIVATE@jobs.chronicle.com/job/12345678/title/">Relative userinfo</a>
      <a href="//jobs.chronicle.com.evil.test/job/12345678/title/">Hostile relative</a>
      <a href="/job/12345678/%2fPRIVATE/">Rejected path</a>
      <a href="https://jobs.chronicle.com/job/3804\n7141/title/">Internal ID control</a>
      <a href="https://jobs.chronicle.\tcom/job/12345678/title/">Internal host control</a>
      <a href="\n https://user:PRIVATE@jobs.chronicle.com/job/12345678/title/ \n">Trimmed userinfo</a>
      <a href="\n https://jobs.chronicle.com.evil.test/job/12345678/title/ \n">Trimmed hostile host</a>
      <a href="${examples[2][2]}&amp;joe_id=2026-02_111477856">Duplicate</a>`}));
    await page.goto('https://jobs.chronicle.com/jobs/accounting-and-finance/?keyword=finance&token=ROOT-SECRET');
    const runtime=new Runtime(),tab='public-board-fixture';
    const session={pages:new Map([[tab,page]]),refs:new Map()};
    const profile={profile:'fixture',origins:examples.map(([, ,url])=>new URL(url).origin),downloads:[]};
    runtime.sessions.set(profile.profile,session);
    const snapshot=await runtime.snapshot(session,page,tab,profile);
    const controls=snapshot.frames[0].controls, jobs=controls.filter(c=>c.public_job_identity);
    assert.equal(jobs.length,300);assert.equal(new Set(jobs.map(c=>c.public_job_identity)).size,300);
    for (const source of ['chronicle','insidehighered','joe']) assert.equal(jobs.filter(c=>c.public_job_identity.startsWith(source+':')).length,100);
    for(const label of ['Hidden','Editable','Empty userinfo','Relative userinfo','Hostile relative','Rejected path','Internal ID control','Internal host control','Trimmed userinfo','Trimmed hostile host','Duplicate'])
      assert.equal(controls.some(c=>c.label===label&&c.public_job_identity),false,label);
    for(const secret of ['PATH-SECRET','QUERY-SECRET','ROOT-SECRET','FRAGMENT-SECRET','PRIVATE']) assert.equal(JSON.stringify(snapshot).includes(secret),false,secret);
    assert.equal(jobs.find(c=>c.label==='Chronicle 0').public_job_link_normalization,'outer_whitespace_trimmed');
    assert.equal(jobs.find(c=>c.label==='IHE 0').public_job_link_normalization,'outer_whitespace_trimmed');
    for(const label of ['Internal ID control','Internal host control'])
      assert.equal(controls.find(c=>c.label===label).public_job_metadata_rejection,'internal_control_characters');
    assert.equal(controls.find(c=>c.label==='Rejected path').public_job_metadata_rejection,'public_path_shape');
    assert.equal(controls.find(c=>c.label==='Hostile relative').public_job_metadata_rejection,'unlisted_origin');
    for(const [source] of examples) {
      const link=jobs.find(c=>c.public_job_identity.startsWith(source+':'));
      await runtime.operation('navigate',{tab_id:tab,url:link.canonical_job_url},profile);
      const detail=await runtime.snapshot(session,page,tab,profile);
      assert.equal(detail.public_job_identity,link.public_job_identity);
      assert.equal(detail.canonical_job_url,link.canonical_job_url);
      assert.equal((await runtime.operation('tabs',{},profile)).tabs[0].canonical_job_url,link.canonical_job_url);
    }
    await assert.rejects(runtime.operation('navigate',{tab_id:tab,url:'https://evil.test/job/1/title/'},profile),{code:'URL_BLOCKED'});
  } finally { await browser?.close(); }
});

test('LinkedIn exposes only exact public IDs on supported detail and search routes', () => {
  const origin = 'https://www.linkedin.com', id = '1234567890';
  const expected = { public_job_identity: `linkedin:${id}`, canonical_job_url: `${origin}/jobs/view/${id}/` };
  for (const path of [
    `/jobs/view/${id}/?tracking=SYNTHETIC#PRIVATE`,
    `/jobs/search/?currentJobId=${id}&keywords=PRIVATE&tracking=SYNTHETIC#PRIVATE`,
    `/jobs/search-results/?%63urrentJobId=${id}`,
  ]) assert.deepEqual(publicJobMetadata(origin + path), expected);
  for (const url of [
    `${origin}/jobs/search/?currentJobId=${id}&CURRENTJOBID=${id}`,
    `${origin}/jobs/search-results/?currentJobId=${id}&%63urrentjobid=3`,
    `${origin}/jobs/search/?currentJobId=${id}%26token%3DPRIVATE`,
    `${origin}/jobs/search/?currentJobId=%20${id}`,
    `${origin}/jobs/search/?currentJobId=1234567890123`,
    `${origin}/jobs/search/?currentJobId=0`,
    `${origin}/jobs/search/?xJobId=${id}`,
    `${origin}/jobs/collections/recommended/?currentJobId=${id}`,
    `${origin}/jobs/search/anything?currentJobId=${id}`,
    `${origin}/jobs/view/${id}/apply/`,
    `https://www.linkedin.com:444/jobs/view/${id}/`,
    `https://www.linkedin.com.evil.test/jobs/view/${id}/`,
    `https://user:PRIVATE@www.linkedin.com/jobs/view/${id}/`,
  ]) assert.deepEqual(publicJobMetadata(url), {}, url);
});

test('LinkedIn rendered job metadata distinguishes selected IDs from exact visible anchors', async () => {
  const origin = 'https://www.linkedin.com', selected = '1234567890', other = '1234567891';
  const browser = await chromium.launch({ headless:true,
    ...(fs.existsSync('/usr/bin/google-chrome-stable') ? { executablePath:'/usr/bin/google-chrome-stable' } : {}) });
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.fulfill({ contentType:'text/html', body:`
      <main><h1>Visible job body</h1>
      <a href="/jobs/view/${other}/?ref=TRACKING-SECRET#FRAGMENT-SECRET">Exact anchor</a>
      <a href="/jobs/search/?currentJobId=1234567892">Search anchor</a>
      <a style="display:none" href="/jobs/view/1234567893/">Hidden</a>
      <div contenteditable="true"><a href="/jobs/view/1234567894/">Editable</a></div>
      </main>` }));
    const raw = `${origin}/jobs/search-results/?currentJobId=${selected}&keywords=SEARCH-SECRET`;
    await page.goto(raw);
    const runtime = new Runtime(), tab = 'linkedin-fixture';
    const session = { pages:new Map([[tab,page]]), refs:new Map() };
    const profile = { profile:'fixture', origins:[origin] };
    runtime.sessions.set(profile.profile, session);
    const snapshot = await runtime.snapshot(session, page, tab, profile);
    assert.equal(snapshot.public_job_identity, `linkedin:${selected}`);
    assert.equal(snapshot.url, origin + '/jobs/search-results/');
    assert.match(snapshot.frames[0].text, /Visible job body/);
    const jobs = snapshot.frames[0].controls.filter(c => c.public_job_identity);
    assert.deepEqual(jobs.map(c => [c.label,c.public_job_identity]), [['Exact anchor',`linkedin:${other}`]]);
    assert.equal(jobs[0].canonical_job_url, `${origin}/jobs/view/${other}/`);
    const {tabs} = await runtime.operation('tabs', {}, profile);
    assert.equal(tabs[0].public_job_identity, `linkedin:${selected}`);
    for (const secret of ['TRACKING-SECRET','FRAGMENT-SECRET','SEARCH-SECRET'])
      assert.equal(JSON.stringify({snapshot,tabs}).includes(secret), false);
  } finally { await browser.close(); }
});

test('LinkedIn snapshot omits the selected ID when the URL changes across the read', async () => {
  const origin = 'https://www.linkedin.com';
  const job = id => `${origin}/jobs/search/?currentJobId=${id}`;
  let url = job('1234567890');
  const top = { url: () => url, evaluate: async () => {
    url = job('1234567891');
    return {text:'Prior body', controls:[], embedded_origins:[]};
  }};
  const page = { url:() => url, frames:() => [top], mainFrame:() => top };
  const runtime = new Runtime();
  const result = await runtime.snapshot({refs:new Map()}, page, 'tab', {origins:[origin]});
  assert.equal(result.public_job_identity, undefined);
  assert.equal(result.url, origin + '/jobs/search/');
  assert.equal(runtime.tabInfo({origins:[]}, 'tab', page).public_job_identity, undefined);
});
