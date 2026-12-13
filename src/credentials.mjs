import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parse } from 'tldts';
import { fail, VAULT_BRIDGE_DIR } from './common.mjs';
const exec = promisify(execFile);
// Legacy/default matching remains exact-origin plus these official adapters.
// Explicit saved modes never fall back to an adapter or another mode.
const officialSources = {
  'https://auth.openai.com': ['https://openai.com', 'https://chatgpt.com'],
  'https://accounts.google.com': ['https://accounts.google.com', 'https://myaccount.google.com', 'https://google.com'],
};
export function matchesVaultOrigin(destination, uris) {
  let target;
  try { target = new URL(destination); } catch { return false; }
  if (target.protocol !== 'https:' || target.username || target.password || !Array.isArray(uris)) return false;
  return uris.some(entry => {
    try {
      const raw = typeof entry === 'string' ? entry : entry?.uri;
      const mode = typeof entry === 'string' ? null : entry?.match;
      if (typeof raw !== 'string' || !raw) return false;
      const u = new URL(raw.includes('://') ? raw : 'https://' + raw);
      if (u.username || u.password || !['https:','http:'].includes(u.protocol)) return false;
      if (mode === 0) {
        // Use the Public Suffix List, including private tenant boundaries.
        // Last-two-label and suffix comparisons would accept unrelated sites.
        const source = parse(u.hostname, { allowPrivateDomains: true, extractHostname: false });
        const dest = parse(target.hostname, { allowPrivateDomains: true, extractHostname: false });
        return !!source.domain && !!dest.domain &&
          (source.isIcann || source.isPrivate) && (dest.isIcann || dest.isPrivate) &&
          source.domain === dest.domain;
      }
      if (mode === 1) return u.host === target.host;
      if (mode === 3) return raw === destination;
      // Never, unknown modes, regex and prefix matching do not silently become
      // host matches. A separately user-approved one-call override is available.
      if (mode != null) return false;
      // Account-wide default settings are not exposed by the bridge. Preserve
      // the conservative legacy behavior for null/default and string entries.
      // HTTP source-only normalization is allowed; actual destination stays HTTPS.
      const source = 'https://' + u.host;
      return source === target.origin || (officialSources[target.origin] || []).includes(source);
    } catch { return false; }
  });
}
export async function fillSavedCredentials({ item_id, password, username, origin, url = origin, currentOrigin, currentUrl, resolveItem, user_approved_override }) {
  if (!/^[a-f0-9-]{36}$/.test(item_id)) fail('INVALID_ITEM', 'A saved Bitwarden item ID is required.');
  let destination;
  try { destination = new URL(url); } catch { fail('CREDENTIAL_ORIGIN', 'Invalid login frame URL.'); }
  if (destination.protocol !== 'https:' || destination.username || destination.password || destination.origin !== origin) fail('CREDENTIAL_ORIGIN', 'Credentials require an exact approved HTTPS login frame.');
  // Approval is supplied by the agent only after the user authorizes this item
  // and destination. This assertion is scoped to one call, never persisted or
  // inferred from page content. Ownership and allowed origins remain mandatory.
  if (user_approved_override !== undefined &&
      (!user_approved_override || typeof user_approved_override !== 'object' ||
       user_approved_override.item_id !== item_id || user_approved_override.origin !== origin)) {
    fail('CREDENTIAL_OVERRIDE', 'User-approved override must name this exact item ID and HTTPS frame origin.');
  }
  if (!await password.isVisible() || (await password.getAttribute('type'))?.toLowerCase() !== 'password') fail('CREDENTIAL_FORM', 'The password reference must identify a visible password input.');
  if (username && (!await username.isVisible() || !['text','email',null].includes((await username.getAttribute('type'))?.toLowerCase() ?? null))) fail('CREDENTIAL_FORM','Username reference must identify a visible text/email input in the same login frame.');
  if (!resolveItem && !VAULT_BRIDGE_DIR)
    fail('VAULT_UNAVAILABLE', 'Set AGENTIC_BROWSER_VAULT_BRIDGE_DIR in the broker environment to enable saved vault fills.');
  let item;
  try {
    if(resolveItem)item=await resolveItem(item_id);
    else {
      const { stdout } = await exec('python3',['-c',`import sys,json\nsys.path.insert(0,sys.argv[1])\nfrom bridge import get_item\ni=get_item(sys.argv[2]);l=i.get('login') or {}\nprint(json.dumps({'username':l.get('username'),'password':l.get('password'),'uris':[{'uri':u.get('uri',''),'match':u.get('match')} for u in l.get('uris',[])]}))`,VAULT_BRIDGE_DIR,item_id],{maxBuffer:64*1024,timeout:20_000});
      item=JSON.parse(stdout);
    }
  }catch{fail('VAULT_UNAVAILABLE','Bitwarden item unavailable or bridge locked. Check bridge status; never restart/unlock it or request a password in chat.');}
  if(!item.password)fail('CREDENTIAL_FORM','Saved item has no password. Nothing was filled.');
  const matched = matchesVaultOrigin(url,item.uris || []);
  if(!matched && !user_approved_override)fail('CREDENTIAL_ORIGIN','Saved URI matching did not authorize this login frame. Nothing was filled. An explicit user-approved override may authorize this item and destination for one call.');
  // Recheck the frame immediately before filling. No secret is returned or persisted.
  if(currentOrigin()!==origin || (currentUrl && currentUrl()!==url))fail('CREDENTIAL_ORIGIN','Login frame changed.');
  if(username){if(!item.username)fail('CREDENTIAL_FORM','Saved username missing.');await username.fill(item.username);}
  if(currentOrigin()!==origin || (currentUrl && currentUrl()!==url))fail('CREDENTIAL_ORIGIN','Login frame changed.');
  await password.fill(item.password);
  item=null;
  return {filled:true,submitted:false,override_used:!matched,instruction:'Credentials filled internally, not submitted. Verify the official form and current task before clicking Sign in; direct MFA remains separate.'};
}
