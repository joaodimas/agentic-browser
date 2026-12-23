import path from 'node:path';
import { Runtime } from './runtime.mjs';
import { fail, privateDir, PERSONAL_PROFILE } from './common.mjs';

// The physical browser owns the persistent profile. Each lease sees a
// separate Runtime session with just its pages, refs and download records.
export class PersonalRuntime extends Runtime {
  shared = true;
  lifecycle = Promise.resolve();
  pageOwners = new WeakMap();
  creatingPages = new Set();
  physicalProfile = { profile: PERSONAL_PROFILE };

  constructor(profileRoot, { desktopDisplay, desktopAuthority, desktops, ...runtimeOptions } = {}) {
    super(runtimeOptions);
    this.profileRoot = profileRoot;
    this.desktopDisplay = desktopDisplay;
    this.desktopAuthority = desktopAuthority;
    this.desktops = desktops;
  }

  viewer(profile) {
    if (profile !== PERSONAL_PROFILE) return;
    return this.sessions.get(PERSONAL_PROFILE);
  }

  activity(profile) {
    return { ...super.activity(profile), viewers: this.viewer(PERSONAL_PROFILE)?.viewers ?? 0 };
  }

  serializeLifecycle(fn) {
    const next = this.lifecycle.catch(() => {}).then(fn);
    this.lifecycle = next;
    return next;
  }

  async start(record) {
    return this.serializeLifecycle(async () => {
      if (this.has(record.profile)) return;
      await super.start(this.physicalProfile, this.profileRoot);
      const physical = this.sessions.get(PERSONAL_PROFILE);
      const task = {
        context: physical.context, root: privateDir(path.join(this.profileRoot, 'task-files', record.profile)),
        record, pages: new Map(), refs: new Map(), activeDownloads: 0,
      };
      this.sessions.set(record.profile, task);
      try { await this.newPage(record, task); }
      catch (error) {
        this.sessions.delete(record.profile);
        this.desktops?.forget(record.profile);
        if (this.sessions.size === 1 && !physical.viewers) await super.stop(PERSONAL_PROFILE);
        throw error;
      }
    });
  }

  async watchContext(_profile, physical) {
    const initialPages = physical.context.pages();
    physical.initialPage = initialPages[0];
    for (const page of initialPages.slice(1)) await page.close();
    if (physical.initialPage && physical.initialPage.url() !== 'about:blank') await physical.initialPage.goto('about:blank');
    await physical.context.route('**/*', async route => {
      const req = route.request();
      // One shared profile, one policy per owning tab. Never union leases.
      if (!req.isNavigationRequest() && req.serviceWorker?.()) return route.continue();
      let owner;
      try {
        const page = req.frame().page();
        owner = this.pageOwners.get(page);
        if (!owner && req.isNavigationRequest()) owner = await this.ownerOf(page);
      } catch { /* A popup can precede its frame. Fail closed for navigation. */ }
      await this.routeRequest(route, owner);
    });
    physical.context.on('page', page => {
      void this.checkNewPage(page).catch(() => page.close().catch(() => {}));
    });
    physical.host.once('exit', () => {
      if (this.sessions.get(PERSONAL_PROFILE) !== physical) return;
      for (const key of this.sessions.keys()) {
        if (key !== PERSONAL_PROFILE) {
          this.invalidateCaptures(key);
          this.sessions.delete(key);
          this.desktops?.forget(key);
        }
      }
    });
  }

  async checkNewPage(page) {
    const owner = await this.ownerOf(page);
    if (owner) {
      const session = this.sessions.get(owner.profile);
      if (this.desktops && session && !session.closing) {
        try {
          if (session.windowId !== await this.windowId(session, page)) {
            await page.waitForLoadState('domcontentloaded', { timeout: 5000 });
            if (!session.closing && !page.isClosed()) await this.desktops.place(owner, page);
          }
        } catch (error) {
          if (!session.closing && !page.isClosed()) {
            console.error('Could not place an owned Chrome popup in its workspace.');
            if (process.env.AGENTIC_BROWSER_TEST === '1') console.error(error);
          }
        }
      }
      return;
    }
    await Promise.allSettled([...this.creatingPages]);
    if (this.pageOwners.has(page) || page.isClosed()) return;
    const physical = this.viewer(PERSONAL_PROFILE);
    if (physical?.initialPage === page) return;
    const windowId = await this.windowId(physical, page);
    const task = [...this.sessions.values()].find(session => !session.closing && session.windowId === windowId);
    if (task) this.adoptPage(task.record, task, page);
    if (!this.pageOwners.has(page) && !page.isClosed()) await page.close();
  }

  async ownerOf(page) {
    const recorded = this.pageOwners.get(page);
    if (recorded) return recorded;
    const opener = await page.opener();
    const owner = opener && this.pageOwners.get(opener);
    const session = owner && this.sessions.get(owner.profile);
    if (session && !session.closing && !page.isClosed()) this.adoptPage(owner, session, page);
    else if (owner && !page.isClosed()) await page.close();
    return this.pageOwners.get(page);
  }

  adoptPage(record, session, page) {
    if (this.pageOwners.has(page)) return;
    this.pageOwners.set(page, record);
    this.trackPage(record, session, page);
  }

  async newPage(record, session) {
    const newWindow = ![...session.pages.values()].some(page => !page.isClosed());
    const pending = this.openThreadTab(session).then(async page => {
      try {
        if (newWindow) {
          session.windowId = await this.windowId(session, page);
          await this.desktops?.place(record, page);
        }
        this.adoptPage(record, session, page);
        return page;
      } catch (error) {
        await page.close().catch(() => {});
        throw error;
      }
    });
    this.creatingPages.add(pending);
    try { return await pending; }
    finally { this.creatingPages.delete(pending); }
  }

  async windowId(session, page) {
    const cdp = await session.context.newCDPSession(page);
    try { return (await cdp.send('Browser.getWindowForTarget')).windowId; }
    finally { await cdp.detach(); }
  }

  async openThreadTab(session) {
    const physical = this.viewer(PERSONAL_PROFILE);
    const initial = physical.initialPage;
    if (initial && !initial.isClosed()) {
      physical.initialPage = undefined;
      return initial;
    }
    const anchor = [...session.pages.values()].find(page => !page.isClosed());
    if (anchor) {
      const [page] = await Promise.all([
        anchor.waitForEvent('popup', { timeout: 5000 }),
        anchor.evaluate(() => { window.open('about:blank', '_blank'); }),
      ]);
      if (session.windowId === await this.windowId(session, page)) return page;
      await page.close();
      fail('WINDOW_MISMATCH', 'Chrome opened a new window instead of a tab. Try again from the thread window.');
    }
    const cdp = await physical.browser.newBrowserCDPSession();
    try {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true });
      for (let attempt = 0; attempt < 20; attempt++) {
        for (const page of session.context.pages()) {
          const pageCDP = await session.context.newCDPSession(page).catch(() => null);
          if (!pageCDP) continue;
          try { if ((await pageCDP.send('Target.getTargetInfo')).targetInfo.targetId === targetId) return page; }
          finally { await pageCDP.detach(); }
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      fail('WINDOW_UNAVAILABLE', 'Chrome did not expose the new thread window.');
    } finally { await cdp.detach(); }
  }

  async prepareHandoff(profile, tabId) {
    const session = this.sessions.get(profile);
    if (!session) fail('BROWSER_STOPPED', 'Resume this browser before handing it off.');
    if (!tabId && session.pages.size !== 1) fail('TAB_REQUIRED', 'Choose the exact sign-in tab ID for the handoff.');
    const page = this.page(session, tabId ?? session.pages.keys().next().value);
    await page.bringToFront();
  }

  async stop(profile) {
    // Runtime.startOne can call stop while its caller already holds lifecycle.
    if (profile === PERSONAL_PROFILE) return super.stop(profile);
    return this.serializeLifecycle(async () => {
      const task = this.sessions.get(profile);
      if (!task) return;
      if (task.activeDownloads) fail('DOWNLOAD_ACTIVE', 'Wait for this task’s downloads before closing its tabs.');
      task.closing = true;
      try {
        await Promise.all([...task.pages.values()].map(page => page.close()));
      } catch (error) {
        task.closing = false;
        throw error;
      }
      this.invalidateCaptures(profile);
      this.sessions.delete(profile);
      this.desktops?.forget(profile);
      await this.stopWhenIdle();
    });
  }

  async stopWhenIdle() {
    const physical = this.viewer(PERSONAL_PROFILE);
    if (physical && this.sessions.size === 1 && !physical.viewers) {
      await super.stop(PERSONAL_PROFILE);
    }
  }

  closeIdle() { return this.serializeLifecycle(() => this.stopWhenIdle()); }
}
