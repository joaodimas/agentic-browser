import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { BrowserError, fail, hash, name, normalizeOrigin, allowsOrigin, privateDir, save, load } from './common.mjs';
import { PublicDestinations } from './public-address.mjs';
import { cleanupDecision, LEASE_GRACE_MS, SESSION_GUIDANCE } from './cleanup.mjs';

export class Registry {
  constructor({ state, profileRoot, runtime, now = () => Date.now(), test = false,
    cleanupMode = 'dry-run', protectedProfiles = [], publicTask }) {
    if (!['dry-run', 'apply'].includes(cleanupMode)) fail('CLEANUP_MODE', 'Cleanup mode must be dry-run or apply.');
    this.cleanupMode = cleanupMode;
    this.publicTask = publicTask;
    this.protectedProfiles = new Set(protectedProfiles.map(name));
    this.state = privateDir(state); this.profileRoot = privateDir(profileRoot);
    this.runtime = runtime; this.now = now; this.test = test;
    this.records = load(path.join(state, 'profiles.json'), { version: 1, profiles: {} });
    if (this.records.version !== 1) fail('STATE_VERSION', 'Unsupported browser registry version; preserve state for review.');
    this.queues = new Map();
    this.runtime.persist = () => this.persist();
  }
  persist() { save(path.join(this.state, 'profiles.json'), this.records); }
  log(profile, client, operation, outcome) {
    // Deliberately excludes URLs, titles, text, arguments, credentials and tokens.
    fs.appendFileSync(path.join(this.state, 'audit.jsonl'), JSON.stringify({ at: new Date(this.now()).toISOString(), profile, client, operation, outcome }) + '\n', { mode: 0o600 });
  }
  async serial(profile, fn) {
    name(profile);
    const previous = this.queues.get(profile) || Promise.resolve();
    const current = previous.catch(() => {}).then(() => fn(() => this.queues.get(profile) === current));
    this.queues.set(profile, current);
    try { return await current; }
    finally { if (this.queues.get(profile) === current) this.queues.delete(profile); }
  }
  publicRecord(p) {
    const lease = p.lease;
    return { profile: p.profile, browser: this.runtime.has(p.profile) ? 'running' : 'stopped',
      state: p.state || 'idle', origins: p.origins, permanent_pin: p.permanentPin ?? null,
      ...(lease?.navigation && { navigation: lease.navigation }),
      ...(lease?.pageResources ? { page_resources: lease.pageResources }
        : lease?.embeddedOrigins && { embedded_origins: [...lease.embeddedOrigins] }),
      owner: lease ? { client: lease.client, owner: lease.owner, task: lease.task, expires_at: lease.pinned || p.permanentPin ? null : new Date(lease.expires).toISOString() } : null,
      pending_user_action: p.userAction || null, handoff_to: p.handoffTo || null,
      download_count: (p.downloads || []).length };
  }
  inventory() { return { profiles: Object.values(this.records.profiles).map(p => this.publicRecord(p)), session_guidance: SESSION_GUIDANCE }; }
  cleanupStatus(p, operationPending = false) {
    return cleanupDecision({
      profile: p.profile, browser: this.runtime.has(p.profile) ? 'running' : 'stopped', state: p.state || 'idle',
      pinned: p.lease?.pinned, expiresAt: p.lease?.expires,
      protectedProfile: this.protectedProfiles.has(p.profile), permanentPin: p.permanentPin, operationPending,
      handoffActivity: Math.max(p.handoffAt ?? -Infinity, p.lastViewerAt ?? -Infinity),
      ...this.runtime.activity(p.profile),
    }, this.now());
  }
  previewCleanup() {
    return Object.values(this.records.profiles).map(p => this.cleanupStatus(p, this.queues.has(p.profile)));
  }
  noteViewerActivity(profile) {
    const p = this.records.profiles[profile];
    if (p?.state === 'user_handoff') {
      p.lastViewerAt = this.now();
      try { this.persist(); }
      catch { console.error('Could not persist browser viewer activity.'); }
    }
  }
  authorize(p, args) {
    const token = args.token;
    if (p?.lease?.pageResources && (p.lease.owner !== args.owner || p.lease.client !== args.client ||
        this.publicTask?.profile !== p.profile || this.publicTask.owner !== args.owner ||
        this.publicTask.client !== args.client || this.publicTask.navigation !== p.lease.navigation ||
        (p.lease.navigation && this.publicTask.task !== p.lease.task)))
      fail('NOT_OWNER', 'This public rendering task is bound to its original operator grant.');
    if (!p?.lease || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || !crypto.timingSafeEqual(Buffer.from(hash(token)), Buffer.from(p.lease.digest))) fail('NOT_OWNER', 'This operation requires the current task lease. Do not reuse another task’s browser.');
    return p;
  }
  clearLease(p) {
    p.lease = null; p.userAction = null; p.handoffTo = null; p.state = 'idle';
    delete p.handoffAt;
    delete p.lastViewerAt;
    this.persist();
  }
  async expire(p) {
    const client = p.lease.client;
    await this.runtime.stop(p.profile);
    this.clearLease(p);
    this.log(p.profile, client, 'expire', 'stopped_owned_browser');
  }
  async acquire({ profile, client, owner, task, origins = [], embedded_origins, page_resources, navigation, ttl_minutes = 30 }) {
    return this.serial(profile, async () => {
      name(client);
      if (typeof owner !== 'string' || owner.length < 1 || owner.length > 160 || typeof task !== 'string' || !task.trim() || task.length > 200) fail('INVALID_OWNER', 'A stable task owner and a short, non-sensitive purpose are required.');
      if (!Number.isInteger(ttl_minutes) || ttl_minutes < 2 || ttl_minutes > 120) fail('INVALID_TTL', 'Lease duration must be 2–120 minutes.');
      if (!Array.isArray(origins) || origins.length > 20)
        fail('INVALID_ORIGIN', 'Supply at most 20 exact HTTPS origins when restricting a browser.');
      const approved = [...new Set(origins.map(o => normalizeOrigin(o, { test: this.test })))];
      const publicMode = page_resources !== undefined || navigation !== undefined;
      const grant = this.publicTask;
      const profileDir = path.join(this.profileRoot, profile);
      // A grant belongs to one new isolated profile and one owner. It is never
      // a default for existing browsers or a way to upgrade a live lease.
      if (publicMode || grant) {
        const matchesScope = navigation === undefined
          ? grant?.navigation === undefined && approved.length && Array.isArray(grant?.origins) &&
            grant.origins.length === approved.length && approved.every(origin => grant.origins.includes(origin))
          : navigation === 'public_https' && grant?.navigation === navigation &&
            grant.task === task && grant.origins === undefined && approved.length === 0;
        if (page_resources !== 'public_https' || embedded_origins !== undefined ||
            this.runtime.shared || profile === 'personal' || !matchesScope ||
            grant?.profile !== profile || grant.client !== client || grant.owner !== owner)
          fail('RESOURCE_AUTHORIZATION', 'A matching isolated public HTTPS grant is required for this owner and task.');
        if (this.records.profiles[profile] || fs.existsSync(profileDir))
          fail('FRESH_PROFILE_REQUIRED', 'Choose a fresh, separate profile. Existing sessions cannot change rendering mode.');
        const destinations = new PublicDestinations();
        if (!(await Promise.all(approved.map(origin => destinations.allows(origin)))).every(Boolean))
          fail('INVALID_ORIGIN', 'Public HTTPS sessions require public HTTPS destinations.');
      }
      if (this.records.profiles[profile]?.publicOnly)
        fail('FRESH_PROFILE_REQUIRED', 'A public rendering profile cannot be reused.');
      let dependencies;
      if (embedded_origins !== undefined) {
        if (!approved.length || !Array.isArray(embedded_origins) || embedded_origins.length > 20)
          fail('INVALID_ORIGIN', 'Resource scoping requires navigation origins and at most 20 exact embedded origins.');
        dependencies = [...new Set(embedded_origins.map(o => normalizeOrigin(o, { test: this.test })))];
        if (dependencies.some(o => approved.includes(o)))
          fail('ORIGIN_OVERLAP', 'Embedded origins must be separate from navigation origins.');
      }
      let p = this.records.profiles[profile];
      // A scoped request must never silently inherit broader persistent permissions.
      if (dependencies && p && (!this.runtime.shared || p.lease) &&
          (!p.origins || p.origins.some(o => !approved.includes(o))))
        fail('ORIGIN_CHANGE', 'Use a fresh task with the requested navigation scope.');
      if (!p || (this.runtime.shared && !p.lease)) {
        p = { profile, origins: approved.length ? approved : null, state: 'idle', downloads: p?.downloads ?? [] };
        this.records.profiles[profile] = p;
      } else if (approved.some(origin => !allowsOrigin(origin, p.origins))) {
        fail('ORIGIN_CHANGE', 'Existing profile origins cannot be silently widened. The owning task may explicitly add a verified sign-in origin.');
      }
      if (p.lease && !this.runtime.has(profile) && !p.lease.pinned && p.state === 'owned'
        && !p.permanentPin && !this.protectedProfiles.has(profile) && this.now() >= p.lease.expires + LEASE_GRACE_MS) {
        this.clearLease(p);
      }
      if (p.lease && !(p.state === 'agent_handoff' && p.handoffTo === client)) fail('BUSY', `Profile is owned by ${p.lease.client}/${p.lease.owner}; preserve its tabs and pending handoff.`);
      if (p.lease) {
        if (dependencies && JSON.stringify(dependencies) !== JSON.stringify(p.lease.embeddedOrigins))
          fail('ORIGIN_CHANGE', 'A handoff cannot change the resource policy.');
        dependencies = p.lease.embeddedOrigins;
      }
      if (p.origins === null && approved.length) p.origins = approved;
      const token = crypto.randomBytes(32).toString('hex');
      p.lease = { client, owner, task, digest: hash(token), ttl: ttl_minutes * 60_000, expires: this.now() + ttl_minutes * 60_000, pinned: false };
      if (dependencies) p.lease.embeddedOrigins = dependencies;
      if (publicMode) {
        p.publicOnly = true;
        if (navigation) {
          p.origins = []; // Null would mean unrestricted web access, including private networks.
          p.lease.navigation = navigation;
        }
        p.lease.pageResources = page_resources;
        p.lease.embeddedOrigins = []; // Keep all existing render-only frame and action guards.
      }
      p.state = 'owned'; p.handoffTo = null; p.userAction = null;
      delete p.handoffAt;
      delete p.lastViewerAt;
      this.persist();
      try { await this.runtime.start(p, path.join(this.profileRoot, profile)); }
      catch (e) { p.lease = null; p.state = 'start_failed'; this.persist(); this.log(profile, client, 'acquire', 'failed'); throw e instanceof BrowserError ? e : new BrowserError('START_FAILED', 'Browser did not start. Existing services were not restarted.'); }
      p.lease.expires = this.now() + p.lease.ttl;
      this.persist();
      this.log(profile, client, 'acquire', 'ok');
      // Capability is returned only to the local adapter, never in MCP/CLI output.
      return { ...this.publicRecord(p), token };
    });
  }
  async operation(op, args) {
    return this.serial(args.profile, async () => {
      const p = this.authorize(this.records.profiles[args.profile], args), lease = p.lease;
      const { client } = lease;
      let result;
      try {
        if (lease.pageResources && (op === 'add_origins' || op === 'pin' || (op === 'handoff' && args.to_client)))
          fail('RESOURCE_AUTHORIZATION', 'A public rendering task cannot change owners or navigation permissions.');
        if (lease.navigation && p.state === 'user_handoff' &&
            !['owned_status','heartbeat','resume'].includes(op))
          fail('HANDOFF_ACTIVE', 'Keep this viewer private until the user returns control.');
        if (['handoff','resume','add_origins'].includes(op)) this.runtime.invalidateCaptures?.(p.profile);
        if (op === 'owned_status' || op === 'heartbeat') result = this.publicRecord(p);
        else if (op === 'pin') {
          const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
          if (!reason || reason.length > 200 || /[\r\n]/.test(reason)) fail('PIN_REASON', 'Supply a short, non-sensitive reason for keeping the browser running.');
          if (!this.runtime.has(p.profile)) fail('BROWSER_STOPPED', 'Resume this browser before pinning it.');
          p.permanentPin = { reason, pinned_at: p.permanentPin?.pinned_at ?? new Date(this.now()).toISOString() };
          this.persist();
          result = this.publicRecord(p);
        } else if (op === 'unpin') {
          delete p.permanentPin;
          lease.expires = this.now() + lease.ttl;
          this.persist();
          result = this.publicRecord(p);
        } else if (op === 'release') {
          if (p.permanentPin) fail('PERMANENT_PIN', 'The user asked to keep this browser running. Unpin it before releasing it.');
          if (['user_handoff','agent_handoff'].includes(p.state) && !args.end_handoff) fail('HANDOFF_ACTIVE', 'A human/agent handoff is pending. Resume first, or explicitly end this task’s handoff before closing.');
          await this.runtime.stop(p.profile); this.clearLease(p);
          result = this.publicRecord(p);
        } else if (op === 'handoff') {
          if (this.runtime.shared && args.to_client) fail('SHARED_HANDOFF', 'Each agent acquires its own personal tabs. Use the personal viewer for human sign-in.');
          await this.runtime.prepareHandoff?.(p.profile, args.tab_id);
          if (args.to_client) { name(args.to_client); p.state = 'agent_handoff'; p.handoffTo = args.to_client; p.userAction = null; }
          else {
            if (p.state !== 'user_handoff') p.handoffAt = this.now();
            p.state = 'user_handoff'; p.handoffTo = null; p.userAction = 'Complete the current sign-in or MFA in the private browser, then resume. Do not send codes in chat.';
          }
          p.lease.pinned = true; this.persist(); result = this.publicRecord(p);
        } else if (op === 'resume') {
          await this.runtime.start(p, path.join(this.profileRoot, p.profile));
          p.state = 'owned'; p.userAction = null; p.handoffTo = null; p.lease.pinned = false;
          delete p.handoffAt;
          delete p.lastViewerAt;
          if (p.permanentPin) this.persist();
          result = this.publicRecord(p);
        } else if (op === 'add_origins') {
          if (!Array.isArray(args.origins) || !args.origins.length || args.origins.length > 10) fail('INVALID_ORIGIN', 'Supply verified official sign-in origins.');
          const added = args.origins.map(o => normalizeOrigin(o, { test: this.test }));
          if (lease.embeddedOrigins && p.state !== 'owned')
            fail('HANDOFF_ACTIVE', 'Preserve scoped permissions during a handoff.');
          if (added.some(o => lease.embeddedOrigins?.includes(o)))
            fail('ORIGIN_OVERLAP', 'An embedded dependency cannot become a navigation origin on this lease.');
          if (p.origins !== null) p.origins = [...new Set([...p.origins, ...added])];
          this.persist(); result = this.publicRecord(p);
        } else {
          if (p.state !== 'owned' && !['snapshot', 'review_form', 'screenshot', 'tabs', 'downloads', 'artifact'].includes(op)) fail('HANDOFF_ACTIVE', 'Browser is in a human/agent handoff. Resume before interacting; do not request verification again.');
          result = await this.runtime.operation(op, args, p);
        }
        this.log(p.profile, client, op, op === 'credential_fill' && result.override_used ? 'user_approved_override' : 'ok');
        return result;
      } catch (e) { this.log(p.profile, client, op, e.code || 'failed'); throw e; }
      finally {
        if (p.lease === lease && !lease.pinned && !p.permanentPin) {
          lease.expires = this.now() + lease.ttl;
          this.persist();
          if (['owned_status', 'heartbeat', 'resume', 'add_origins', 'unpin'].includes(op) && result) {
            result.owner.expires_at = new Date(lease.expires).toISOString();
          }
        }
      }
    });
  }
  async sweep() {
    if (this.cleanupMode !== 'apply') return;
    for (const p of Object.values(this.records.profiles)) {
      if (this.cleanupStatus(p, this.queues.has(p.profile)).action !== 'would_close') continue;
      await this.serial(p.profile, async isTail => {
        if (isTail() && this.cleanupStatus(p).action === 'would_close') await this.expire(p);
      });
    }
  }
  async close() { for (const p of Object.keys(this.records.profiles)) await this.runtime.stop(p); }
}
