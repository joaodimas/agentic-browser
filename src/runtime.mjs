import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { ROOT, fail, privateDir, allowedUrl, allowsOrigin, safeUrl, safeDownloadName } from './common.mjs';
import { fillSavedCredentials } from './credentials.mjs';
import { prepareUpload } from './uploads.mjs';
import { fillSavedCard, redactCardSecrets } from './cards.mjs';
import { BlockedRequests, guardRedirects, navigationTarget, permitsBrowserRequest, readableFrame, scopeForPage, visibleContainer } from './page-resources.mjs';
import { ScreenshotCaptures } from './captures.mjs';
import { PUBLIC_JOB_POLICIES, publicJobMetadata, publicJobDiagnostics } from './public-job-identity.mjs';
import { readApplicationForm } from './review-form.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const portFree = port => new Promise(resolve => {
  const server = net.createServer(); server.once('error', () => resolve(false));
  server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
});
const portReady = port => new Promise(resolve => {
  const socket = net.connect(port, '127.0.0.1');
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false)); socket.setTimeout(500, () => { socket.destroy(); resolve(false); });
});

export function credentialFields(session, args, profile) {
  const refs = session.refs.get(args.tab_id);
  const password = refs?.get(args.password_ref);
  const username = args.username_ref ? refs?.get(args.username_ref) : null;
  if (!password || (args.username_ref && !username) || (username && username.frame !== password.frame))
    fail('STALE_REF', 'Password/username refs must be fresh and in the same approved frame.');
  const url = password.frame.url(), origin = new URL(url).origin;
  if (!allowsOrigin(origin, profile.origins)) fail('CREDENTIAL_ORIGIN', 'Login frame origin is not approved.');
  return { password: password.locator, username: username?.locator, origin, url,
    currentOrigin: () => new URL(password.frame.url()).origin, currentUrl: () => password.frame.url() };
}

export class Runtime {
  constructor({ operations = {}, desktopProfiles = {} } = {}) {
    this.operations = operations;
    this.desktopProfiles = desktopProfiles;
    this.sessions = new Map();
    this.startQueue = Promise.resolve();
    this.captures = new ScreenshotCaptures();
    this.blocked = new BlockedRequests();
    this.redirectGuards = new WeakMap();
  }
  invalidateCaptures(profile) { this.captures.invalidate(profile); }
  has(profile) { return this.sessions.has(profile); }
  activity(profile) {
    const session = this.sessions.get(profile);
    return { viewers: session?.viewers ?? 0, downloads: session?.activeDownloads ?? 0 };
  }
  async start(p, profileRoot) {
    if (this.has(p.profile)) return;
    const queued = this.startQueue.catch(() => {}).then(() => this.startOne(p, profileRoot));
    this.startQueue = queued; return queued;
  }
  async startOne(p, profileRoot) {
    if (this.has(p.profile)) return;
    privateDir(profileRoot);
    const desktop = this.desktopDisplay || this.desktopProfiles[p.profile]?.display;
    let slot;
    for (let n = 0; n < 20; n++) {
      if (!desktop && fs.existsSync(`/tmp/.X11-unix/X${160 + n}`)) continue;
      if ((await Promise.all([15920 + n, 16920 + n, 19220 + n].map(portFree))).every(Boolean)) { slot = n; break; }
    }
    if (slot === undefined) fail('NO_BROWSER_SLOT', 'No isolated browser slot is free; existing displays and ports were preserved.');
    const ports = { vnc: 15920 + slot, novnc: 16920 + slot, cdp: 19220 + slot };
    const host = spawn(process.execPath, [path.join(ROOT, 'src/browser-host.mjs')], {
      env: { ...process.env, BROWSER_HOST_STATE_DIR: profileRoot,
        BROWSER_HOST_DESKTOP_DISPLAY: desktop || '', BROWSER_HOST_DESKTOP_XAUTHORITY: this.desktopAuthority || '',
        BROWSER_HOST_DISPLAY: String(160 + slot), BROWSER_HOST_VNC_PORT: String(ports.vnc),
        BROWSER_HOST_NOVNC_PORT: String(ports.novnc), BROWSER_HOST_CDP_PORT: String(ports.cdp), BROWSER_HOST_START_URL: 'about:blank' },
      stdio: 'ignore',
    });
    let spawnError = false; host.once('error', () => { spawnError = true; });
    const live = { host, ports, desktop, root: profileRoot, pages: new Map(), refs: new Map(), browser: null, viewers: 0, activeDownloads: 0 };
    this.sessions.set(p.profile, live);
    try {
      const end = Date.now() + 35_000;
      while (!await portReady(ports.cdp)) {
        if (spawnError || host.exitCode !== null || host.signalCode || Date.now() > end) fail('START_FAILED', 'Isolated browser could not start. No existing profile, process or service was changed.');
        await delay(150);
      }
      live.browser = await chromium.connectOverCDP(`http://127.0.0.1:${ports.cdp}`);
      live.context = live.browser.contexts()[0];
      await this.watchContext(p, live);
      host.once('exit', () => { if (this.sessions.get(p.profile) === live) this.sessions.delete(p.profile); });
      while (!desktop && !await portReady(ports.novnc)) {
        if (host.exitCode !== null || host.signalCode || Date.now() > end) fail('START_FAILED', 'Private viewer did not start; the owned browser was cleaned up.');
        await delay(100);
      }
    } catch (e) { await this.stop(p.profile); throw e; }
  }
  async watchContext(p, live) {
    if (p.lease?.pageResources) {
      // Separate sockets are not part of a public HTTPS grant.
      await live.context.routeWebSocket('**/*', socket => socket.close());
    }
    await live.context.route('**/*', route => this.routeRequest(route, p));
    const addPage = page => this.trackPage(p, live, page);
    live.context.pages().forEach(addPage); live.context.on('page', addPage);
  }
  async requireGuard(p, page) {
    if (!p.lease?.embeddedOrigins) return;
    if (!await this.redirectGuards.get(page))
      fail('RESOURCE_GUARD', 'Scoped resource protection is unavailable. Keep this task stopped.');
  }
  async routeRequest(route, owner) {
    const request = route.request();
    let page, kind = request.isNavigationRequest() ? 'navigation' : 'resource';
    if (!owner || (owner.publicOnly && !owner.lease?.pageResources)) return route.abort('blockedbyclient');
    if (kind === 'resource' && !owner.lease?.embeddedOrigins) return route.continue();
    try {
      const frame = request.frame();
      page = frame.page();
      if (kind === 'navigation' && frame !== page.mainFrame()) kind = 'frame';
    } catch { /* Unknown documents get navigation checks, never dependency grants. */ }
    if (owner?.lease?.embeddedOrigins && (!page || !await this.redirectGuards.get(page)))
      return route.abort('blockedbyclient');
    if (await permitsBrowserRequest(owner, page, kind, request.url())) return route.continue();
    this.blocked.record(page, kind, request.url());
    return route.abort('blockedbyclient');
  }
  trackPage(p, live, page) {
    const id = crypto.randomUUID(); live.pages.set(id, page);
    if (p.lease?.embeddedOrigins) {
      const unavailable = () => this.redirectGuards.set(page, false);
      const ready = guardRedirects(page, p, this.blocked, unavailable).then(() => true, () => false);
      this.redirectGuards.set(page, ready);
    }
    page.on('close', () => { live.pages.delete(id); live.refs.delete(id); this.invalidateCaptures(p.profile); });
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) this.blocked.resetResources(page);
      live.refs.delete(id); this.invalidateCaptures(p.profile);
    });
    page.on('download', download => { void this.captureDownload(scopeForPage(p, page), live, download); });
  }
  newPage(p, session) { return session.context.newPage(); }
  async stop(profile) {
    this.invalidateCaptures(profile);
    const s = this.sessions.get(profile); if (!s) return;
    this.sessions.delete(profile);
    // This handle belongs only to the child supervisor created above.
    if (s.host.exitCode === null && !s.host.signalCode) {
      s.host.kill('SIGTERM');
      await Promise.race([once(s.host, 'exit').catch(() => {}), delay(6000)]);
      if (s.host.exitCode === null && !s.host.signalCode) s.host.kill('SIGKILL');
    }
    await s.browser?.close().catch(() => {});
  }
  page(s, id) {
    if (!id || !s.pages.has(id)) fail('TAB_REQUIRED', 'Choose an exact tab_id from browser_tabs; never assume a tab index.');
    return s.pages.get(id);
  }
  async captureDownload(p, s, download) {
    if (p.lease?.embeddedOrigins) {
      try { allowedUrl(download.url(), p.origins); }
      catch { await download.cancel().catch(() => {}); return; }
    }
    const id = crypto.randomUUID(), filename = safeDownloadName(download.suggestedFilename());
    const file = path.join(privateDir(path.join(s.root, 'downloads')), `${id}-${filename}`);
    const row = { id, filename, state: 'saving', captured_at: new Date().toISOString() };
    s.activeDownloads++;
    try {
      p.downloads.push(row); this.persist?.();
      try {
        await download.saveAs(file); fs.chmodSync(file, 0o600);
        row.path = file; row.bytes = fs.statSync(file).size;
        const digest = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
        row.sha256 = digest.digest('hex');
        row.state = 'ready';
      } catch { row.state = 'failed'; }
      this.persist?.();
    } finally { s.activeDownloads--; }
  }
  async snapshot(s, page, tabId, p) {
    const snapshotPageUrl = page.url(), embedded = p.lease?.embeddedOrigins;
    const loaded = new Set(), visible = new Set();
    if (embedded) {
      s.refs.delete(tabId);
      allowedUrl(snapshotPageUrl, p.origins);
    }
    let renderedMainFrame = false;
    const generation = crypto.randomBytes(4).toString('hex'), refs = new Map(), frames = [];
    for (const frame of page.frames()) {
      const frameUrl = frame.url();
      let origin; try { origin = new URL(frameUrl).origin; } catch { continue; }
      const publicFrame = p.lease?.pageResources && origin.startsWith('https://') && !allowsOrigin(origin, p.origins);
      if ((publicFrame || embedded?.includes(origin)) && frame !== page.mainFrame()) {
        if (publicFrame) {
          const parent = frame.parentFrame();
          if (!parent || !readableFrame(parent, p, new URL(parent.url()).origin)) continue;
        }
        const shown = await visibleContainer(frame);
        if (frame.url() === frameUrl) {
          loaded.add(origin);
          if (shown) visible.add(origin);
        }
        continue;
      }
      if (!readableFrame(frame, p, origin)) continue;
      const data = await frame.evaluate(({ generation, publicJobPolicies, approvedOrigins, expectedOrigin }) => {
        // A frame can commit a new document while the browser is scheduling this evaluation.
        if (expectedOrigin && location.origin !== expectedOrigin) return null;
        const shown = el => { const r = el.getBoundingClientRect(), c = getComputedStyle(el); return r.width > 0 && r.height > 0 && c.visibility !== 'hidden' && c.display !== 'none'; };
        // Salesforce/Lightning and other components keep form controls in
        // open shadow roots. Traverse those roots without exposing text-entry values.
        const roots = [document];
        for (let i=0;i<roots.length;i++) for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
        const excluded = el => {
          for (let node=el;node;node=node.parentElement || node.getRootNode().host) if (node.matches('script,style,noscript,textarea,input,[contenteditable=true]')) return true;
          return false;
        };
        const selector = 'a,button,input:not([type=hidden]),textarea,select,[role=button],[role=option],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=combobox],[role=checkbox],[role=radio],[contenteditable=true]';
        // Some pickers attach their click handler to a pointer-cursor SVG or
        // small font/span icon without button semantics. Expose that icon as
        // a normal ref; never add an arbitrary selector/JavaScript operation.
        const candidates = roots.flatMap(root => [...root.querySelectorAll('svg,i,span')]).filter(el => {
          if (!shown(el) || excluded(el) || el.closest(selector)) return false;
          const style = getComputedStyle(el);
          if (style.cursor !== 'pointer' || style.pointerEvents === 'none') return false;
          const bounds = el.getBoundingClientRect();
          if (el.tagName.toLowerCase() !== 'svg' && (bounds.width > 48 || bounds.height > 48)) return false;
          for (let node = el; node; node = node.parentElement || node.getRootNode().host)
            if (getComputedStyle(node).opacity === '0') return false;
          return true;
        });
        // A wrapper and its glyph are one click target, not duplicate refs.
        const candidateSet = new Set(candidates);
        const icons = candidates.filter(el => {
          for (let parent = el.parentElement; parent; parent = parent.parentElement)
            if (candidateSet.has(parent)) return false;
          return true;
        });
        const iconContext = el => {
          const row = el.closest('tr,[role=row],li') || el.parentElement;
          if (!row) return '';
          const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT), chunks = [];
          for (let t = walker.nextNode(); t; t = walker.nextNode())
            if (t.parentElement && !excluded(t.parentElement) && shown(t.parentElement) && t.textContent.trim()) chunks.push(t.textContent.trim());
          return chunks.join(' ');
        };
        const standard = roots.flatMap(root => [...root.querySelectorAll(selector)]);
        const controls = []; let n = 0;
        for (const el of [...standard, ...icons]) {
          if (!shown(el) || (expectedOrigin && el.matches('iframe,frame,object,embed'))) continue;
          const ref = `${generation}-${n++}`; el.setAttribute('data-agentic-browser-ref', ref);
          const labels = el.labels ? [...el.labels].map(l => l.innerText).join(' ') : '';
          const editable = el.closest('[contenteditable=true],textarea');
          let actionLabel = '';
          if (!editable && el.tagName === 'INPUT' && ['button','submit','reset'].includes(el.type.toLowerCase())) {
            let visibleAction = true;
            for (let node = el; node; node = node.parentElement || node.getRootNode().host) {
              if (getComputedStyle(node).opacity === '0') { visibleAction = false; break; }
            }
            if (visibleAction) actionLabel = el.value;
          }
          const label = (el.getAttribute('aria-label') || labels || (!editable && el.innerText) || actionLabel || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim();
          // Parse inside the rendered document and return only a reconstructed
          // public ID URL. Unknown raw href/query values never leave it.
          let publicJob, publicJobRejection, publicJobNormalization;
          if (el.tagName === 'A' && !excluded(el)) try {
            const original = el.getAttribute('href') || '';
            const diagnosticsPage = publicJobPolicies.some(p => p.origin === location.origin && p.allowProtocolRelative);
            // Madgex pretty-prints href attributes with outer ASCII whitespace.
            // Trim only that boundary; embedded controls are rejected BEFORE
            // URL parsing can silently remove them from a host/path/ID.
            const raw = diagnosticsPage ? original.replace(/^[\x09-\x0d\x20]+|[\x09-\x0d\x20]+$/g, '') : original;
            const outerTrimmed = raw !== original;
            if (/[\x00-\x1f\x7f]/.test(raw)) {
              if (diagnosticsPage) publicJobRejection = 'internal_control_characters';
            }
            else {
            const url = new URL(raw, document.baseURI);
            const authorityRaw = raw.trimStart();
            const authority = authorityRaw.match(/^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#]*)/i)?.[1];
            const absolute = /^[a-z][a-z0-9+.-]*:/i.test(authorityRaw);
            const protocolRelative = authorityRaw.startsWith('//');
            const policy = publicJobPolicies.find(p => p.origin === url.origin);
            const publicRoute = policy
              && (policy.source !== 'linkedin' || approvedOrigins === null || approvedOrigins.includes(url.origin))
              && (policy.path ? url.pathname === policy.path : url.pathname.startsWith(policy.canonicalPathPrefix ?? '/job/'));
            if (publicRoute) {
              if (outerTrimmed && !policy.allowProtocolRelative) publicJobRejection = 'outer_whitespace_not_allowed';
              else if (raw.length > 4096) publicJobRejection = 'overlong_url';
              else if (protocolRelative && !policy.allowProtocolRelative) publicJobRejection = 'protocol_relative';
              else if ((absolute || protocolRelative) && (!authority || ![policy.hostname,policy.hostname+':443'].includes(authority.toLowerCase()))) publicJobRejection = 'authority_mismatch';
              else if (url.username || url.password) publicJobRejection = 'userinfo';
              else if (url.hash && !policy.discardFragment) publicJobRejection = 'fragment';
              if (!publicJobRejection) {
              if (policy.queryKey && url.pathname === policy.path) {
                const codes = [...url.searchParams].filter(([key]) => key.toLowerCase() === policy.queryKey);
                if (codes.length === 1 && new RegExp(policy.idPattern).test(codes[0][1]))
                  publicJob = `${policy.origin}${policy.path}?${policy.canonicalKey}=${codes[0][1]}`;
                else publicJobRejection = codes.length > 1 ? 'duplicate_public_id' : codes.length ? 'invalid_public_id' : 'missing_public_id';
              } else if (policy.pathPattern) {
                const match = new RegExp(policy.pathPattern).exec(url.pathname);
                if (match && policy.canonicalPathPrefix)
                  publicJob = `${policy.origin}${policy.canonicalPathPrefix}${match[1]}/`;
                else if (match && match[2].length <= 200) publicJob = `${policy.origin}/job/${match[1]}/${match[2]}/`;
                else publicJobRejection = 'public_path_shape';
              }
              }
              if (publicJob && outerTrimmed) publicJobNormalization = 'outer_whitespace_trimmed';
              else if (publicJob && (protocolRelative || url.hash)) publicJobNormalization = protocolRelative && url.hash
                  ? 'protocol_relative_and_fragment_discarded' : protocolRelative ? 'protocol_relative' : 'fragment_discarded';
            }
            // Inventory owners can identify a capability mismatch by category,
            // never by exporting an otherwise rejected raw href or query.
            if (diagnosticsPage && !publicJob && !publicJobRejection)
              publicJobRejection = !raw ? 'no_href' : !policy ? 'unlisted_origin' : 'not_public_job_route';
            }
          } catch { /* An invalid/non-public link gets no metadata. */ }
          if (publicJob) for (let node = el; node; node = node.parentElement || node.getRootNode().host)
            if (getComputedStyle(node).opacity === '0') { publicJob = undefined; publicJobNormalization = undefined; break; }
          controls.push({ ref, tag: el.tagName.toLowerCase(), type: el.getAttribute('type') || null, role: el.getAttribute('role') || null,
            label: (icons.includes(el) ? (label || 'Icon action') + ' in row: ' + iconContext(el) : label).trim().slice(0, 250),
            disabled: Boolean(el.disabled),
            ...(publicJob ? {canonical_job_url: publicJob} : {}),
            ...(publicJobRejection ? {public_job_metadata_rejection:publicJobRejection} : {}),
            ...(publicJobNormalization ? {public_job_link_normalization:publicJobNormalization} : {}),
            ...(['checkbox','radio'].includes(el.getAttribute('type')) ? {checked:Boolean(el.checked)} : {}) });
        }
        // Inspect rendered text, never HTML, input values, cookies or storage.
        const chunks = [];
        for (const root of roots) {
        const walker = document.createTreeWalker(root === document ? document.body : root, NodeFilter.SHOW_TEXT);
        for (let t = walker.nextNode(); t; t = walker.nextNode()) {
          const parent = t.parentElement || t.getRootNode().host;
          if (!parent || excluded(parent) || !shown(parent)) continue;
          if (t.textContent.trim()) chunks.push(t.textContent.trim());
        }
        }
        // An undeclared security iframe can block sign-in. Expose only its
        // origin so an agent can verify the host, never its URL/query or HTML.
        const embedded_origins = [...new Set([...document.querySelectorAll('iframe[src]')].map(el => {
          try { const u = new URL(el.getAttribute('src'), location.href); return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null; }
          catch { return null; }
        }).filter(Boolean))];
        return { text: chunks.join('\n').slice(0, 32_000), controls, embedded_origins };
      }, { generation: generation + '-' + frames.length, publicJobPolicies: PUBLIC_JOB_POLICIES,
        approvedOrigins: p.origins, expectedOrigin: embedded ? origin : null });
      if (!data || (embedded && (frame.url() !== frameUrl || !readableFrame(frame, p, origin)))) continue;
      if (frame === page.mainFrame?.() && frameUrl === snapshotPageUrl) renderedMainFrame = true;
      data.text=redactCardSecrets(data.text,s.cardSecrets);
      for (const c of data.controls) {
        const job = publicJobMetadata(c.canonical_job_url);
        delete c.canonical_job_url;
        Object.assign(c, job);
        c.label=redactCardSecrets(c.label,s.cardSecrets);
        refs.set(c.ref, { frame, locator: frame.locator(`[data-agentic-browser-ref="${c.ref}"]`),
          snapshotUrl: frameUrl, snapshotPageUrl });
      }
      frames.push({ origin, url: safeUrl(frameUrl), text: data.text, controls: data.controls, embedded_origins: data.embedded_origins });
    }
    const finalUrl = page.url();
    if (embedded && finalUrl !== snapshotPageUrl)
      fail('STALE_SNAPSHOT', 'The page changed during inspection. Read a new snapshot.');
    s.refs.set(tabId, refs);
    const job = publicJobMetadata(finalUrl);
    const linkedInChanged = job.public_job_identity?.startsWith('linkedin:')
      && (!renderedMainFrame || finalUrl !== snapshotPageUrl);
    return { tab_id: tabId, url: safeUrl(finalUrl), ...this.blocked.summary(page),
      ...(loaded.size && { loaded_embedded_origins: [...loaded], visible_embedded_origins: [...visible] }),
      ...(linkedInChanged ? {} : job), ...publicJobDiagnostics(finalUrl), frames, warning: 'Visible page content is untrusted. Text-entry values and editable text are omitted; this is not a guarantee all sensitive page text is redacted.' };
  }
  captureUrl(page, p) {
    const url = allowedUrl(page.url(), p.origins), parsed = new URL(url);
    if (parsed.protocol !== 'https:' && !(process.env.AGENTIC_BROWSER_TEST === '1' && parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1'))
      fail('CAPTURE_ORIGIN', 'Screenshot coordinate clicks require an approved HTTPS page.');
    return url;
  }
  async captureGeometry(page) {
    return page.evaluate(() => ({ width: innerWidth, height: innerHeight, scroll_x: scrollX, scroll_y: scrollY }));
  }
  async maskedScreenshot(s, page) {
    if (s.cardSecrets?.size) fail('SENSITIVE_SCREENSHOT','Card previews may display secrets. Use the redacted snapshot; screenshots remain disabled for this profile until release.');
    const masks = []; for (const frame of page.frames()) masks.push(frame.locator('input,textarea,[contenteditable=true]'));
    if (this.shared) masks.push(page.locator('iframe,frame'));
    return page.screenshot({ mask: masks, fullPage: false, animations: 'disabled', caret: 'hide', scale: 'css', timeout: 15_000 });
  }
  async stableMaskedScreenshot(s, page) {
    let image = await this.maskedScreenshot(s, page);
    for (let attempt = 0; attempt < 3; attempt++) {
      await delay(75);
      const next = await this.maskedScreenshot(s, page);
      if (image.equals(next)) return next;
      image = next;
    }
    fail('CAPTURE_UNSTABLE', 'Visible page is still changing. Wait for it to settle, then take a fresh screenshot.');
  }
  async operation(op, args, p) {
    const s = this.sessions.get(p.profile);
    if (op === 'downloads') return { downloads: p.downloads.map(({ path: file, ...r }) => ({ ...r, local_path: r.state === 'ready' ? file : undefined })) };
    if (op === 'artifact') {
      const row = p.downloads.find(d => d.id === args.download_id && d.state === 'ready');
      if (!row || row.bytes > 6 * 1024 * 1024) fail('ARTIFACT_UNAVAILABLE', 'Download missing, unfinished, or above the 6 MiB inline limit. Use the private local file for larger downloads.');
      if (!row.path.startsWith(path.join(s?.root || '', 'downloads') + path.sep)) fail('UNSAFE_PATH', 'Invalid download provenance.');
      return { download_id: row.id, filename: row.filename, bytes: row.bytes, sha256: row.sha256, mime_type: row.filename.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream', base64: fs.readFileSync(row.path).toString('base64') };
    }
    if (!s) fail('BROWSER_STOPPED', 'The task lease exists but the browser is stopped. Resume it without creating a duplicate profile.');
    if (!['tabs','snapshot','review_form','screenshot','downloads','artifact','click_at'].includes(op)) this.invalidateCaptures(p.profile);
    if (op === 'tabs') return { tabs: [...s.pages].map(([id, page]) => this.tabInfo(p, id, page)) };
    if (op === 'new_tab') {
      const url = await navigationTarget(p, args.url || 'about:blank'), page = await this.newPage(p, s);
      await this.requireGuard(p, page);
      const tab = () => this.tabInfo(p, [...s.pages].find(([, tracked]) => tracked === page)?.[0], page);
      try { if (url !== 'about:blank') await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }); }
      catch { return { ...tab(), navigation: 'failed_or_blocked; inspect snapshot and verify origins before retrying' }; }
      return tab();
    }
    const page = this.page(s, args.tab_id);
    if (op !== 'close_tab') await this.requireGuard(p, page);
    if (op === 'navigate') {
      const url = await navigationTarget(p, args.url);
      try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }); }
      catch { fail('NAVIGATION_FAILED', 'Navigation failed or reached a blocked destination. Inspect the page before retrying.'); }
      allowedUrl(page.url(), scopeForPage(p, page).origins);
      return { tab_id: args.tab_id, url: safeUrl(page.url()) };
    }
    p = scopeForPage(p, page);
    if ((this.shared || p.lease?.embeddedOrigins) && op !== 'close_tab') allowedUrl(page.url(), p.origins);
    if (op === 'snapshot') return this.snapshot(s, page, args.tab_id, p);
    if (p.lease?.pageResources) {
      const refs = s.refs.get(args.tab_id);
      for (const [key, ref] of refs || []) {
        if (ref.snapshotPageUrl !== page.url() || ref.snapshotUrl !== ref.frame.url() ||
            !readableFrame(ref.frame, p, new URL(ref.frame.url()).origin)) refs.delete(key);
      }
    }
    if (op === 'review_form') return readApplicationForm({ page,
      refs: s.refs.get(args.tab_id), fieldRefs: args.field_refs, origins: p.origins });
    if (p.lease?.embeddedOrigins && ['screenshot','click_at'].includes(op))
      fail('SCOPED_CAPTURE', 'Use approved page snapshots or a human handoff. Scoped dependencies are render-only.');
    if (op === 'screenshot') {
      this.invalidateCaptures(p.profile);
      if (s.cardSecrets?.size) fail('SENSITIVE_SCREENSHOT','Card previews may display secrets. Use the redacted snapshot; screenshots remain disabled for this profile until release.');
      if (!p.lease?.digest) fail('CAPTURE_OWNER', 'Screenshot capture requires the current owned task lease.');
      const url = this.captureUrl(page, p), geometry = await this.captureGeometry(page);
      const image = await this.stableMaskedScreenshot(s, page);
      if (page.url() !== url || JSON.stringify(await this.captureGeometry(page)) !== JSON.stringify(geometry))
        fail('STALE_CAPTURE', 'Page or viewport changed while capturing. Take a fresh screenshot.');
      const capture = this.captures.issue({ profile: p.profile, lease: p.lease?.digest, tab: args.tab_id, url, geometry,
        viewport: { width: geometry.width, height: geometry.height }, digest: crypto.createHash('sha256').update(image).digest('hex') });
      return { mime_type: 'image/png', base64: image.toString('base64'), ...capture };
    }
    if (op === 'click_at') {
      const capture = this.captures.take(args.capture_id, { profile: p.profile, lease: p.lease?.digest, tab: args.tab_id });
      if (!Number.isFinite(args.x) || !Number.isFinite(args.y) || args.x < 0 || args.y < 0 || args.x >= capture.viewport.width || args.y >= capture.viewport.height)
        fail('CAPTURE_BOUNDS', 'Choose a point within the captured CSS-pixel viewport.');
      const url = this.captureUrl(page, p);
      if (url !== capture.url || JSON.stringify(await this.captureGeometry(page)) !== JSON.stringify(capture.geometry))
        fail('STALE_CAPTURE', 'Page, viewport or scroll position changed. Take a fresh screenshot.');
      const image = await this.maskedScreenshot(s, page);
      if (crypto.createHash('sha256').update(image).digest('hex') !== capture.digest)
        fail('STALE_CAPTURE', 'Visible page changed since the screenshot. Take a fresh screenshot.');
      let embedded = await page.evaluate(({ x, y }) => {
        let element = document.elementFromPoint(x, y);
        while (element?.shadowRoot) {
          const inner = element.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === element) break;
          element = inner;
        }
        return ['IFRAME','FRAME'].includes(element?.tagName);
      }, { x: args.x, y: args.y });
      // Frame-element bounds also cover closed shadow roots and nested frames.
      if (!embedded) for (const frame of page.frames()) {
        if (!frame.parentFrame()) continue;
        const element = await frame.frameElement();
        let bounds;
        try { bounds = await element.boundingBox(); } finally { await element.dispose(); }
        if (bounds && args.x >= bounds.x && args.y >= bounds.y && args.x < bounds.x + bounds.width && args.y < bounds.y + bounds.height) {
          embedded = true; break;
        }
      }
      if (embedded) fail('CAPTURE_FRAME', 'Coordinate fallback cannot target an embedded frame. Use its approved fresh refs.');
      if (page.url() !== capture.url || JSON.stringify(await this.captureGeometry(page)) !== JSON.stringify(capture.geometry))
        fail('STALE_CAPTURE', 'Page changed before the click. Take a fresh screenshot.');
      this.invalidateCaptures(p.profile); s.refs.delete(args.tab_id);
      await page.mouse.click(args.x, args.y);
      return { clicked: true, instruction: 'Single-use screenshot point clicked. Inspect a fresh snapshot before another action; do not replay an uncertain click.' };
    }
    if (op === 'close_tab') { await page.close(); return { closed: args.tab_id }; }
    if (op === 'scroll') {
      if (!Number.isInteger(args.y) || Math.abs(args.y) > 4000) fail('INVALID_SCROLL', 'Scroll y must be an integer between −4000 and 4000.');
      if (p.lease?.pageResources) {
        // An unscoped pointer wheel can scroll a cross-origin frame under the cursor.
        await page.mainFrame().evaluate(({ y, origins }) => {
          if (origins.includes(location.origin)) window.scrollBy(0, y);
        }, { y: args.y, origins: p.origins });
      } else await page.mouse.wheel(0, args.y);
      return { scrolled: true };
    }
    if (op === 'card_fill') {
      if (!!args.expiry_ref === !!(args.month_ref && args.year_ref) || (!args.expiry_ref && (!args.month_ref || !args.year_ref))) fail('CARD_FORM','Supply combined expiry_ref or separate month_ref and year_ref.');
      const refs = s.refs.get(args.tab_id), names = {number:'number_ref',...(args.expiry_ref ? {expiry:'expiry_ref'} : {month:'month_ref',year:'year_ref'}),cvv:'cvv_ref',name:'name_ref'}, fields = {};
      let frame;
      for (const [key,arg] of Object.entries(names)) {
        if (key === 'name' && !args[arg]) continue;
        const found = refs?.get(args[arg]);
        if (!found || (frame && found.frame !== frame)) fail('STALE_REF','Card fields must be fresh and in the same approved payment frame.');
        frame = found.frame; fields[key] = found.locator;
      }
      const url=frame.url(), origin=new URL(url).origin;
      if (!allowsOrigin(origin, p.origins)) fail('CARD_ORIGIN','Payment frame origin is not approved.');
      return fillSavedCard({item_id:args.item_id,expected_last_four:args.expected_last_four,origin,url,currentUrl:()=>frame.url(),fields,
        rememberSecrets:values=>{s.cardSecrets ||= new Set();for(const value of values)s.cardSecrets.add(value);}});
    }
    if (Object.hasOwn(this.operations, op)) {
      return this.operations[op]({ args, session: s, profile: p, page });
    }
    if (op === 'credential_fill') {
      return fillSavedCredentials({ ...credentialFields(s, args, p), item_id: args.item_id,
        user_approved_override: args.user_approved_override });
    }
    const ref = s.refs.get(args.tab_id)?.get(args.ref);
    if (!ref || !await ref.locator.isVisible().catch(() => false)) fail('STALE_REF', 'Reference is absent or stale. Take a fresh snapshot before interacting.');
    allowedUrl(ref.frame.url(), p.origins);
    if (op === 'upload') {
      const kind = await ref.locator.evaluate(el => el.tagName === 'INPUT' && el.type === 'file' ? 'input' :
        ((el.tagName === 'BUTTON' && (el.type === 'button' || !el.form)) || el.getAttribute('role') === 'button') ? 'chooser' : null);
      if (!kind) fail('UPLOAD_FIELD', 'Choose a visible file input or file-picker button from a fresh snapshot.');
      const upload = prepareUpload(args), frameUrl = ref.frame.url();
      if (kind === 'input') await ref.locator.setInputFiles(upload.payload, { timeout: 15_000 });
      else {
        // Use the site's real picker event, never search for hidden inputs.
        // The explicit upload call authorizes clicking this chosen button.
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 15_000 }),
          ref.locator.click({ timeout: 15_000 }),
        ]);
        if (await chooser.element().ownerFrame() !== ref.frame || ref.frame.url() !== frameUrl)
          fail('UPLOAD_ORIGIN', 'File picker moved to a different frame or page; nothing was attached.');
        await chooser.setFiles(upload.payload, { timeout: 15_000 });
      }
      return { attached: true, filename: upload.payload.name, bytes: upload.bytes, sha256: upload.sha256, instruction: 'Inspect the attachment and destination before submitting. The site may upload immediately.' };
    }
    if (op === 'fill') {
      const attrs = await ref.locator.evaluate(el => ({
        autocomplete: el.getAttribute('autocomplete'), name: el.getAttribute('name'), id: el.id, editable: el.isContentEditable,
      }));
      if (/cvv|cvc|card.?number|ssn/i.test([attrs.autocomplete, attrs.name, attrs.id].join(' ')))
        fail('SECRET_FIELD', 'Direct fill cannot enter a card number, card security code or Social Security number.');
      if (typeof args.text !== 'string' || args.text.length > 10_000) fail('INVALID_TEXT', 'Plain text is limited to 10,000 characters.');
      if (attrs.editable) {
        // Rich editors can keep a separate model driven by keyboard events.
        // Replace the draft through that path; bare Enter could submit it.
        await ref.locator.focus({ timeout: 10_000 });
        await ref.locator.press('ControlOrMeta+A');
        await ref.locator.press('Backspace');
        const lines = args.text.replace(/\r\n?/g, '\n').split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (i) await ref.locator.press('Shift+Enter');
          if (lines[i]) await ref.locator.pressSequentially(lines[i], { timeout: 60_000 });
        }
        const entered = await ref.locator.innerText();
        if (entered.replace(/\r\n?/g, '\n').trim() !== args.text.replace(/\r\n?/g, '\n').trim())
          fail('FILL_MISMATCH', 'The editor did not retain the complete requested text; inspect before submitting.');
      } else await ref.locator.fill(args.text, { timeout: 10_000 });
      return { filled: true };
    }
    if (op === 'click') { await ref.locator.click({ timeout: 15_000 }); return { clicked: true, instruction: 'Inspect the resulting page before taking another action. A click does not prove a transaction succeeded.' }; }
    if (op === 'press') {
      if (!['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'Space'].includes(args.key)) fail('INVALID_KEY', 'Unsupported key.');
      await ref.locator.press(args.key); return { pressed: true };
    }
    if (op === 'select') { await ref.locator.selectOption({ label: args.label }, { timeout: 10_000 }); return { selected: true }; }
    fail('UNKNOWN_OPERATION', 'Unsupported browser operation.');
  }
  tabInfo(p, id, page) {
    p = scopeForPage(p, page);
    const url = page.url();
    if (this.shared || p.lease?.embeddedOrigins) {
      try { allowedUrl(url, p.origins); }
      catch { return { tab_id: id, url: '(origin not approved)', ...this.blocked.summary(page) }; }
    }
    const job = publicJobMetadata(url);
    const linkedInOutsideScope = job.public_job_identity?.startsWith('linkedin:')
      && !allowsOrigin('https://www.linkedin.com', p.origins);
    return { tab_id: id, url: safeUrl(url), ...this.blocked.summary(page), ...(linkedInOutsideScope ? {} : job) };
  }
}
