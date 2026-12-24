import { PublicDestinations } from './public-address.mjs';
import { allowedUrl, allowsOrigin, fail } from './common.mjs';

// Navigation origins are the only origins the agent may operate on. Opt-in
// dependencies may render *under* an approved page, never as that page.
export function permitsRequest(owner, page, kind, url) {
  if (!owner || owner.publicOnly || owner.lease?.pageResources) return false; // public mode requires the asynchronous address check
  if (kind === 'resource' && !owner.lease?.embeddedOrigins) return true;
  try {
    allowedUrl(url, owner.origins);
    return true;
  } catch { /* A dependency is not a fallback for a top-level request. */ }
  if (!['frame', 'resource'].includes(kind) || !owner.lease?.embeddedOrigins) return false;
  try {
    const top = allowedUrl(page.url(), owner.origins);
    if (top === 'about:blank') return false;
    allowedUrl(url, owner.lease.embeddedOrigins);
    return true;
  } catch { return false; }
}

// A public-web grant is separate from a resource grant. Neither is ever
// represented by null (unrestricted origins). Records are local to a single
// tab and lease. Only a permitted top-level network request earns an entry.
const policies = new WeakMap();
const documents = new WeakMap();
function policy(lease) {
  if (!policies.has(lease)) policies.set(lease, new PublicDestinations());
  return policies.get(lease);
}

function webLease(owner) {
  return owner.lease?.navigation === 'public_https' && owner.lease.pageResources === 'public_https' &&
    Array.isArray(owner.origins) && owner.origins.length === 0;
}

// Narrow every read or action to the current document. A loaded third party
// never becomes an agent-controlled frame, even if visited in a different tab.
export function scopeForPage(owner, page) {
  if (!webLease(owner)) return owner;
  const record = documents.get(page);
  if (record?.lease !== owner.lease) return owner;
  try {
    const { origin, protocol } = new URL(page.url());
    if (protocol === 'https:' && record.origins.has(origin)) return { ...owner, origins: [origin] };
  } catch { /* No document scope. */ }
  return owner;
}

// Reject a bad target before even creating a new tab. The actual outgoing
// request and each redirect are checked independently at the network boundary.
export async function navigationTarget(owner, raw) {
  if (raw === 'about:blank' || !webLease(owner)) return allowedUrl(raw, owner.origins);
  const lease = owner.lease;
  if (typeof raw !== 'string' || !await policy(lease).allows(raw) || owner.lease !== lease)
    fail('URL_BLOCKED', 'A publicly reachable HTTPS destination is required.');
  return new URL(raw).href;
}

export async function permitsBrowserRequest(owner, page, kind, raw) {
  if (!owner?.lease?.pageResources) return permitsRequest(owner, page, kind, raw);
  const lease = owner.lease;
  const web = webLease(owner);
  if (lease.pageResources !== 'public_https' || !Array.isArray(owner.origins) ||
      (!web && (!owner.origins.length || lease.navigation !== undefined))) return false;
  try {
    const main = kind === 'navigation';
    if (!main && !['frame', 'resource'].includes(kind)) return false;
    if (main && !web) allowedUrl(raw, owner.origins);
    const parent = () => allowedUrl(page.url(), scopeForPage(owner, page).origins);
    const from = main ? null : parent();
    if (from === 'about:blank' || !await policy(lease).allows(raw) || owner.lease !== lease) return false;
    if (!main) return from === parent();
    if (web) {
      let record = documents.get(page);
      if (record?.lease !== lease) {
        record = { lease, origins: new Set() };
        documents.set(page, record);
      }
      const origin = new URL(raw).origin;
      record.origins.delete(origin);
      record.origins.add(origin);
      if (record.origins.size > 64) record.origins.delete(record.origins.values().next().value);
    }
    return true;
  } catch { return false; }
}

export function readableFrame(frame, owner, origin) {
  if (!allowsOrigin(origin, owner.origins)) return false;
  if (!owner.lease?.embeddedOrigins) return true;
  try {
    for (let parent = frame.parentFrame(); parent; parent = parent.parentFrame())
      if (!allowsOrigin(new URL(parent.url()).origin, owner.origins)) return false;
    return true;
  } catch { return false; }
}

// Inspect only the embedding element. A visible container is not proof that
// the embedded service is usable, signed in or has accepted a human check.
export async function visibleContainer(frame) {
  let handle;
  try {
    handle = await frame.frameElement();
    return await handle.isVisible();
  } catch { return false; }
  finally { await handle?.dispose().catch(() => {}); }
}

// Per-page, in-memory diagnostics. Never retain the URL, headers, userinfo,
// body, error string, or any frame contents. Return copies to callers.
export class BlockedRequests {
  navigations = new WeakMap();
  resources = new WeakMap();

  record(page, kind, raw) {
    try {
      const { protocol, origin } = new URL(raw);
      if (!page || protocol !== 'https:') return;
      if (kind === 'navigation') {
        const recent = (this.navigations.get(page) || []).filter(o => o !== origin);
        this.navigations.set(page, [...recent, origin].slice(-8));
      } else {
        const recent = (this.resources.get(page) || []).filter(r => r.kind !== kind || r.origin !== origin);
        this.resources.set(page, [...recent, { kind, origin }].slice(-8));
      }
    } catch { /* Diagnostics must never affect enforcement. */ }
  }

  resetResources(page) { this.resources.delete(page); }

  summary(page) {
    const resources = this.resources.get(page);
    return { blocked_navigation_origins: [...(this.navigations.get(page) || [])],
      ...(resources && { blocked_resources: resources.map(row => ({ ...row })) }) };
  }
}

// Playwright routes only the first URL of a redirect chain. Chrome's Fetch
// domain pauses subsequent requests before sending them, including a redirect
// from an approved page into an otherwise render-only host. Attach to this
// owned page only. Do not replay requests, fetch bodies or override headers.
export async function guardRedirects(page, owner, blocked, unavailable) {
  const session = await page.context().newCDPSession(page);
  const { frameTree } = await session.send('Page.getFrameTree');
  const top = frameTree.frame.id;
  const requests = { patterns: [{ requestStage: 'Request' }] };
  const children = { autoAttach: true, waitForDebuggerOnStart: true, flatten: false,
    filter: [{ type: 'iframe' }, { exclude: true }] };
  // A cross-site iframe can run in its own Chrome process. Bind the same
  // policy before its first script. Each channel has its own command IDs.
  const enable = 1, watchChildren = 2;
  let id = watchChildren;
  const channel = (send, sessionId) => (method, params = {}, command = ++id) =>
    send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: command, method, params }) });

  async function handle(send, method, event) {
    if (method === 'Target.attachedToTarget')
      return channel(send, event.sessionId)('Fetch.enable', requests, enable);
    if (method === 'Target.receivedMessageFromTarget') {
      const child = channel(send, event.sessionId), message = JSON.parse(event.message);
      if (message.method) return handle(child, message.method, message.params);
      if (message.id !== enable && message.id !== watchChildren) return;
      if (message.error) return unavailable();
      if (message.id === enable) return child('Target.setAutoAttach', children, watchChildren);
      return child('Runtime.runIfWaitingForDebugger');
    }
    if (method !== 'Fetch.requestPaused') return;
    const { requestId, frameId, resourceType, redirectedRequestId } = event;
    const kind = resourceType !== 'Document' ? 'resource'
      : frameId && frameId !== top ? 'frame' : 'navigation';
    if (redirectedRequestId && !await permitsBrowserRequest(owner, page, kind, event.request.url)) {
      blocked.record(page, kind, event.request.url);
      return send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    }
    return send('Fetch.continueRequest', { requestId });
  }
  const send = session.send.bind(session);
  for (const event of ['Target.attachedToTarget', 'Target.receivedMessageFromTarget', 'Fetch.requestPaused'])
    session.on(event, data => { void handle(send, event, data)?.catch(() => { /* Detached target. */ }); });
  await send('Fetch.enable', requests);
  await send('Target.setAutoAttach', children);
}
