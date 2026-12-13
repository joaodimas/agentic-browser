import { existsSync } from 'node:fs';

// Both entry points use the same optional machine-owned workspace setup.
export async function loadLocalSetup() {
  const location = new URL('../local/browser.mjs', import.meta.url);
  if (process.env.AGENTIC_BROWSER_LOCAL_SETUP === '0' || !existsSync(location)) return {};
  return import(location.href);
}
