import path from 'node:path';
import crypto from 'node:crypto';
import { STATE, name, privateDir, load, save, rpc, fail, PERSONAL_PROFILE, PERSONAL_SOCKET } from './common.mjs';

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
        try { return await this.request({ ...args, operation: 'owned_status', client: this.client, owner: this.owner, token: leases[args.profile] }); }
        catch (e) { if (!['NOT_OWNER', 'LEASE_EXPIRED'].includes(e.code)) throw e; delete leases[args.profile]; save(this.cache, leases); }
      }
      const result = await this.request({ ...args, operation, client: this.client, owner: this.owner });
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
