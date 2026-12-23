import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const LOCAL = path.join(ROOT, 'local');
const localConfig = path.join(LOCAL, 'config');
const localInstall = fs.existsSync(localConfig);
const defaultState = path.join(os.homedir(), '.local/state/agentic-browser');
// Keep Unix socket paths short even when the checkout is deeply nested.
const installState = localInstall
  ? path.join(defaultState, 'instances', crypto.createHash('sha256').update(ROOT).digest('hex').slice(0, 12))
  : defaultState;
export const STATE = process.env.AGENTIC_BROWSER_STATE_DIR || installState;
export const SOCKET = path.join(STATE, 'broker.sock');
export const PROFILE_ROOT = process.env.AGENTIC_BROWSER_PROFILE_DIR || (localInstall
  ? path.join(LOCAL, 'profiles')
  : path.join(os.homedir(), '.local/share/agentic-browser'));
export const DEFAULT_WEB_PORT = 19830;
export const VAULT_BRIDGE_DIR = process.env.AGENTIC_BROWSER_VAULT_BRIDGE_DIR;
export function configDirectory(env = process.env, home = os.homedir()) {
  return env.AGENTIC_BROWSER_CONFIG_DIR || (localInstall ? localConfig : path.join(home, '.config/agentic-browser'));
}
export const CONFIG = configDirectory();
export const PERSONAL_PROFILE = 'personal';
export const PERSONAL_SOCKET = process.env.AGENTIC_BROWSER_PERSONAL_SOCKET || (localInstall
  ? path.join(STATE, 'personal.sock')
  : path.join(os.homedir(), '.local/state/agentic-browser-personal/broker.sock'));
export class BrowserError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
export const fail = (code, message) => { throw new BrowserError(code, message); };
export const hash = value => crypto.createHash('sha256').update(value).digest('hex');
export function name(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(value)) fail('INVALID_NAME', 'Use a lowercase profile name, letters/digits/hyphens, at most 48 characters.');
  return value;
}
export function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(dir).isSymbolicLink() || fs.statSync(dir).uid !== process.getuid()) fail('UNSAFE_PATH', 'Private directory must be owned by this user and not a symlink.');
  fs.chmodSync(dir, 0o700);
  return dir;
}
export function save(file, value) {
  privateDir(path.dirname(file));
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('UNSAFE_PATH', 'Refusing a symlink output.');
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
}
export function load(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
export function normalizeOrigin(raw, { test = false } = {}) {
  if (typeof raw !== 'string' || /[\\*\s?#@]/.test(raw)) fail('INVALID_ORIGIN', 'Supply a single exact origin.');
  let u; try { u = new URL(raw); } catch { fail('INVALID_ORIGIN', 'An exact HTTPS origin is required.'); }
  if (u.username || u.password || u.hash || u.search || u.pathname !== '/' || u.hostname.includes('*') || !/^https?:\/\/[^/]+\/?$/i.test(raw)) fail('INVALID_ORIGIN', 'Supply an origin only, without path, credentials, query or fragment.');
  if (u.protocol !== 'https:' && !(test && u.protocol === 'http:' && u.hostname === '127.0.0.1')) fail('INVALID_ORIGIN', 'Only HTTPS origins are allowed.');
  return u.origin;
}
// Null is an unrestricted web lease. An absent scope grants no access.
export function allowsOrigin(origin, origins) {
  return origins === null ? /^https?:\/\//.test(origin) : origins?.includes(origin) === true;
}
export function allowedUrl(raw, origins) {
  if (raw === 'about:blank') return raw;
  let u; try { u = new URL(raw); } catch { fail('URL_BLOCKED', 'Invalid browser URL.'); }
  if (u.username || u.password || !['https:', 'http:'].includes(u.protocol) || !allowsOrigin(u.origin, origins)) fail('URL_BLOCKED', 'Navigation origin is not approved for this profile.');
  return u.href;
}
export function isSelectusValidationPath(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return false; }
  return decoded === '/dmz/' || /^\/dmz\/(?:[0-9]+:){5}ofo_:fid\/$/.test(decoded);
}

export function safeUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol === 'about:') return 'about:blank';
    const connectConfirmation = '/connect/session/confirm/';
    if (u.pathname.startsWith(connectConfirmation)) return u.origin + connectConfirmation;
    if (['https://facultyrecruiting.epfl.ch', 'https://www.facultyhiring.oec.uzh.ch'].includes(u.origin)
        && isSelectusValidationPath(u.pathname)) return u.origin + '/dmz/';
    if (u.origin === 'https://oauth2.shared.lumessetalentlink.com' && u.pathname.startsWith('/link/'))
      return u.origin + '/link/';
    if (['https://facultyrecruiting.epfl.ch', 'https://www.facultyhiring.oec.uzh.ch'].includes(u.origin)
        && u.pathname.startsWith('/auth/'))
      return u.origin + '/auth/';
    if (['https://facultyrecruiting.epfl.ch', 'https://www.facultyhiring.oec.uzh.ch'].includes(u.origin)
        && u.pathname.startsWith('/refereedashboard/')) return u.origin + '/refereedashboard/';
    const base = u.origin + u.pathname;
    if (u.origin === 'https://secure.dc4.pageuppeople.com'
        && /^\/apply\/[0-9]+\/(aw|sd)\/applicationForm\/(viewApplication|viewAnswers|home)\.asp$/.test(u.pathname)
        && !u.username && !u.password && !/^https:\/\/[^/?#]*@/i.test(raw)) {
      const selectors = new URLSearchParams();
      for (const key of ['lApplicationID', 'lJobID']) {
        const values = [...u.searchParams].filter(([name]) => name.toLowerCase() === key.toLowerCase())
          .map(([, value]) => value);
        if (values.length > 1 || values.some(value => !/^[0-9]+$/.test(value))) return base;
        if (values.length) selectors.set(key, values[0]);
      }
      return base + (selectors.size ? '?' + selectors.toString() : '');
    }
    return base;
  } catch { return '(unavailable)'; }
}
export function safeDownloadName(raw) {
  const clean = path.basename(String(raw).replaceAll('\\', '/')).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
  return clean && !/^\.+$/.test(clean) ? clean : 'download';
}
export function rpc(payload, socket = SOCKET) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request({ socketPath: socket, path: '/rpc', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      let data = ''; res.on('data', c => { data += c; if (data.length > 32 * 1024 * 1024) req.destroy(new Error('Response exceeds limit')); });
      res.on('end', () => { try { const parsed = JSON.parse(data); if (!parsed.ok) reject(new BrowserError(parsed.error.code, parsed.error.message)); else resolve(parsed.result); } catch (e) { reject(e); } });
    });
    req.setTimeout(90_000, () => req.destroy(new Error('Broker request timed out; inspect status before retrying an uncertain action.')));
    req.on('error', e => reject(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? new BrowserError('BROKER_UNAVAILABLE', 'Start the broker with npm start or start agentic-browser.service if installed.') : e));
    req.end(body);
  });
}
