export const LEASE_GRACE_MS = 10 * 60_000;
export const HANDOFF_REVIEW_MS = 48 * 60 * 60_000;
export const SESSION_GUIDANCE = 'Acquire a named task profile with a stable owner and exact authorized origins. If the operator enabled the optional personal profile, use it for tasks that should share site logins. Release your task browser when done to close its tabs and preserve saved logins. Use separate profiles for distinct identities or when the user requests isolation. Pin only when explicitly asked to keep live tabs open. Keep pending sign-in handoffs open until resumed or explicitly cancelled.';

export function cleanupDecision({
  profile, browser, state, pinned, expiresAt, protectedProfile, permanentPin, handoffActivity,
  operationPending, viewers, downloads,
}, now) {
  const row = (action, reason) => ({ profile, browser, state, action, reason });
  if (permanentPin) return row('keep', 'Permanently pinned: ' + permanentPin.reason);
  if (protectedProfile) return row('keep', 'Protected profile.');
  if (state === 'user_handoff') {
    if (viewers > 0) return row('keep', 'A private viewer is connected to the sign-in handoff.');
    if (!Number.isFinite(handoffActivity)) return row('keep', 'Sign-in handoff is pinned. Viewer activity history is unavailable.');
    if (now - handoffActivity >= HANDOFF_REVIEW_MS) return row('review', 'Sign-in handoff has been idle for at least 48 hours. Resume it or explicitly end it.');
    return row('keep', 'Sign-in handoff is pinned.');
  }
  if (state === 'agent_handoff' || pinned) return row('keep', 'Lease is pinned for handoff.');
  if (operationPending) return row('keep', 'A browser operation is queued or running.');
  if (browser === 'stopped') return row('skip', 'Browser already stopped.');
  if (viewers > 0) return row('keep', 'A private viewer is connected.');
  if (downloads > 0) return row('keep', 'A download is in progress.');
  if (!Number.isFinite(expiresAt)) return row('keep', 'No ordinary lease expiration is recorded.');
  if (now < expiresAt) return row('keep', 'Task lease is current.');
  if (now < expiresAt + LEASE_GRACE_MS) return row('keep', 'Task lease is in its 10-minute grace period.');
  if (viewers === undefined || downloads === undefined) return row('review', 'Lease expired, but live viewer and download activity cannot be verified.');
  return row('would_close', 'Task lease expired at least 10 minutes ago, with no browser operation, viewer, or download active.');
}

export function cleanupReport(profiles, source, existingServices) {
  return {
    mode: 'dry-run', source, profiles,
    would_close: profiles.filter(p => p.action === 'would_close').length,
    existing_services: existingServices,
  };
}

export async function previewCleanup(request, client, protectedProfiles = []) {
  try {
    return await request({ operation: 'cleanup_preview' });
  } catch (error) {
    if (error.code !== 'UNKNOWN_OPERATION') throw error;
  }
  // Older brokers can supply live inventory but cannot attest to activity.
  // An expired lease on one of those brokers is review-only.
  const inventory = await request({ operation: 'inventory', client });
  const now = Date.now();
  const profiles = inventory.profiles.map(p => cleanupDecision({
    profile: p.profile, browser: p.browser, state: p.state,
    pinned: Boolean(p.owner && p.owner.expires_at === null),
    expiresAt: Date.parse(p.owner?.expires_at),
    protectedProfile: protectedProfiles.includes(p.profile),
    permanentPin: p.permanent_pin,
  }, now));
  return cleanupReport(profiles, 'legacy-broker-inventory', inventory.existing_services);
}
