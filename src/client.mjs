import path from 'node:path';
import crypto from 'node:crypto';
import { STATE, name, normalizeOrigin, privateDir, load, save, rpc, fail, PERSONAL_PROFILE, PERSONAL_SOCKET } from './common.mjs';

function sameOrigins(requested, active) {
  if (!Array.isArray(requested) || !Array.isArray(active)) return false;
  try {
    const origins = new Set(requested.map(url => normalizeOrigin(url, { test: process.env.AGENTIC_BROWSER_TEST === '1' })));
    return origins.size === active.length && active.every(o => origins.has(o));
  } catch { return false; }
}

async function browserRequest(body) {
  if (body.profile === PERSONAL_PROFILE) return rpc(body, PERSONAL_SOCKET);
  const current = await rpc(body);
  if (body.operation !== 'inventory') return current;
  try {
    const personal = await rpc(body, PERSONAL_SOCKET);
    return { ...current, personal_profile: personal.personal_profile, profiles: [...current.profiles, ...personal.profiles],
      session_guidance: personal.session_guidance };
  } catch (error) {
    if (error.code !== 'BROKER_UNAVAILABLE') throw error;
    return current;
  }
}

export class BrowserClient {
  constructor({ client = process.env.AGENTIC_BROWSER_CLIENT || 'local', owner = process.env.AGENTIC_BROWSER_OWNER || process.env.CODEX_THREAD_ID || process.env.CLAUDE_SESSION_ID, request = browserRequest, state = STATE } = {}) {
    name(client);
    this.client = client; this.owner = owner || `connection-${crypto.randomUUID()}`; this.request = request;
    this.cache = path.join(privateDir(path.join(state, 'clients')), `${client}-${crypto.createHash('sha256').update(this.owner).digest('hex').slice(0,24)}.json`);
  }
  async call(operation, args = {}) {
    if (operation === 'inventory') return this.request({ operation, client: this.client });
    const leases = load(this.cache, {});
    if (operation === 'acquire') {
      // Idempotent acquire preserves an active MFA handoff; resume is explicit.
      if (leases[args.profile]) {
        try {
          const active = await this.request({ ...args, operation: 'owned_status', client: this.client, owner: this.owner, token: leases[args.profile] });
          if (args.page_resources !== active.page_resources || args.navigation !== active.navigation ||
              (active.navigation && args.task !== active.owner?.task) ||
              (active.page_resources && (args.embedded_origins !== undefined ||
                !sameOrigins(args.origins === undefined && active.navigation ? [] : args.origins, active.origins))))
            fail('ORIGIN_CHANGE', 'The active task has a different rendering grant.');
          if (args.embedded_origins !== undefined &&
              (!sameOrigins(args.origins, active.origins) || !sameOrigins(args.embedded_origins, active.embedded_origins)))
            fail('ORIGIN_CHANGE', 'The current lease has a different policy. Preserve active handoffs.');
          return active;
        }
        catch (e) { if (!['NOT_OWNER', 'LEASE_EXPIRED'].includes(e.code)) throw e; delete leases[args.profile]; save(this.cache, leases); }
      }
      const op = args.navigation !== undefined ? 'acquire_public_web'
        : args.page_resources !== undefined ? 'acquire_public_https'
        : args.embedded_origins === undefined ? operation : 'acquire_scoped';
      const result = await this.request({ ...args, operation: op, client: this.client, owner: this.owner });
      leases[args.profile] = result.token; save(this.cache, leases);
      const { token, ...publicResult } = result;
      return publicResult;
    }
    if (!leases[args.profile]) fail('NO_LOCAL_LEASE', 'This client/task has no lease for that profile. Acquire it or request a handoff from its owner.');
    const result = await this.request({ ...args, operation, client: this.client, owner: this.owner, token: leases[args.profile] });
    if (operation === 'release') { delete leases[args.profile]; save(this.cache, leases); }
    return result;
  }
}
