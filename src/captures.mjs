import crypto from 'node:crypto';
import { fail } from './common.mjs';

export const CAPTURE_TTL_MS = 45_000;

// Ephemeral screenshot capabilities never enter the persistent profile ledger.
export class ScreenshotCaptures {
  constructor({ now = () => Date.now() } = {}) { this.now = now; this.records = new Map(); }
  invalidate(profile) {
    for (const [id, capture] of this.records) if (capture.profile === profile) this.records.delete(id);
  }
  issue(capture) {
    this.invalidate(capture.profile);
    const capture_id = crypto.randomUUID(), expires = this.now() + CAPTURE_TTL_MS;
    this.records.set(capture_id, { ...capture, expires });
    return { capture_id, capture_expires_at: new Date(expires).toISOString(), viewport: capture.viewport };
  }
  take(id, binding) {
    const capture = this.records.get(id);
    if (!capture) fail('STALE_CAPTURE', 'Capture is absent, consumed or invalidated. Take a fresh screenshot; do not replay an uncertain click.');
    // Consume before every validation/click attempt, including failed attempts.
    this.records.delete(id);
    if (capture.profile !== binding.profile || capture.lease !== binding.lease || capture.tab !== binding.tab)
      fail('CAPTURE_MISMATCH', 'Capture belongs to a different owner or tab. Take a fresh screenshot.');
    if (capture.expires <= this.now()) fail('CAPTURE_EXPIRED', 'Screenshot capture expired. Take a fresh screenshot.');
    return capture;
  }
}
