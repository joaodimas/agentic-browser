import { allowedUrl, fail, safeUrl } from './common.mjs';

const REVIEW_ROUTES = [
  ['https://jobs.lse.ac.uk', /^\/App\/Application[0-9]+\/section[0-9]+\/?$/],
  ['https://dossier.interfolio.com', /^\/facultysearch\/applications\/[0-9]+\/?$/],
  ['https://dossier.ap1.interfolio.com', /^\/facultysearch\/applications\/[0-9]+\/?$/],
  ['https://econjobmarket.org', /^\/applications\/[0-9]+\/show\/?$/],
];

const SENSITIVE_FIELD = new RegExp([
  /password|passcode|one[\s_-]*time|\botp\b|\bmfa\b|two[\s_-]*factor|authenticat/,
  /verification[\s_-]*code|security[\s_-]*(?:code|answer|question)/,
  /recovery[\s_-]*(?:code|key|phrase)|secret|token|csrf|xsrf|session[\s_-]*(?:id|key)/,
  /social[\s_-]*security|\bssn\b|national[\s_-]*(?:id|identification)[\s_-]*(?:number|no)?/,
  /tax[\s_-]*id|passport[\s_-]*(?:number|no)/,
  /bank[\s_-]*account|routing[\s_-]*(?:number|code)|\biban\b|\bswift\b/,
  /(?:credit|debit)[\s_-]*card|card[\s_-]*(?:number|cvv|cvc|security)|\bcvv\b|\bcvc\b/,
  /account[\s_-]*(?:number|no\b)|private[\s_-]*key|seed[\s_-]*phrase/,
].map(pattern => pattern.source).join('|'), 'i');

export function isApplicationReviewUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false;
  if (url.origin === 'https://academicjobsonline.org') {
    return url.pathname === '/ajo' && /^\?(?:view-[0-9]+-[0-9]+|apply-[0-9]+)$/.test(url.search);
  }
  if (url.search) {
    const parameters = [...url.searchParams];
    if (!['https://dossier.interfolio.com', 'https://dossier.ap1.interfolio.com'].includes(url.origin)
      || parameters.length !== 1 || parameters[0][0] !== 'section'
      || !/^[a-z_-]{1,40}$/i.test(parameters[0][1])) return false;
  }
  return REVIEW_ROUTES.some(([origin, pattern]) => url.origin === origin && pattern.test(url.pathname));
}

async function assertReviewContext(page, frame, expectedPageUrl, expectedFrameUrl, origins) {
  if (page.url() !== expectedPageUrl || frame.url() !== expectedFrameUrl)
    fail('REVIEW_NAVIGATION', 'Page or frame changed during review. Take a fresh snapshot.');
  allowedUrl(expectedPageUrl, origins);
  allowedUrl(expectedFrameUrl, origins);
  if (!isApplicationReviewUrl(expectedPageUrl) || !isApplicationReviewUrl(expectedFrameUrl))
    fail('REVIEW_ROUTE', 'Saved form review is limited to verified application-review routes.');
  const authentication = await frame.evaluate(() => {
    const shown = element => {
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height) return false;
      for (let node = element; node; node = node.parentElement || node.getRootNode().host) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      }
      return true;
    };
    const roots = [document];
    for (let i = 0; i < roots.length; i++)
      for (const node of roots[i].querySelectorAll('*')) if (node.shadowRoot) roots.push(node.shadowRoot);
    const controls = roots.flatMap(root => [...root.querySelectorAll('input')]);
    if (controls.some(element => shown(element) && (element.type === 'password'
      || /(?:current-password|new-password|one-time-code)/i.test(element.autocomplete)))) return true;
    const headings = roots.flatMap(root => [...root.querySelectorAll('h1,h2,h3,[role=heading]')]);
    return headings.some(element => shown(element)
      && /^(?:sign[ -]?in|log[ -]?in|login|authenticate|authentication|(?:verify|confirm) (?:your )?(?:identity|email|account)|two.factor|multi.factor|enter (?:(?:your|the) )?(?:(?:verification|security) )?code|verification (?:required|needed))\b/i.test(element.innerText.trim()));
  });
  if (authentication) fail('REVIEW_AUTH_CONTEXT', 'Login and authentication forms cannot be read through saved form review.');
  if (page.url() !== expectedPageUrl || frame.url() !== expectedFrameUrl)
    fail('REVIEW_NAVIGATION', 'Page or frame changed during review. Take a fresh snapshot.');
}

function inspectReviewControl(element, sensitivePattern) {
  const shown = () => {
    const box = element.getBoundingClientRect();
    if (!box.width || !box.height) return false;
    for (let node = element; node; node = node.parentElement || node.getRootNode().host) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    }
    return true;
  };
  if (!shown() || element.type === 'hidden') return { status: 'excluded', reason: 'not_visible' };
  const tag = element.tagName.toLowerCase();
  const type = tag === 'input' ? element.type.toLowerCase() : null;
  const labels = element.labels ? [...element.labels].map(label => label.innerText).join(' ') : '';
  const label = (element.getAttribute('aria-label') || labels || element.getAttribute('placeholder')
    || element.getAttribute('name') || '').trim();
  const metadata = [label, element.getAttribute('name'), element.id,
    element.getAttribute('autocomplete'), element.getAttribute('data-testid')].filter(Boolean).join(' ');
  const codeOnly = [label, element.getAttribute('name'), element.id, element.getAttribute('placeholder')]
    .filter(Boolean).some(value => /^(?:code|pin)\s*[:*]?$/i.test(value.trim()));
  const postalCode = /\b(?:zip|postal|post)[\s_-]*code\b|\bzip\b/i.test(label);
  if (new RegExp(sensitivePattern, 'i').test(metadata) || type === 'password' || (codeOnly && !postalCode))
    return { status: 'excluded', reason: 'sensitive_field' };
  const allowedTypes = ['text', 'email', 'tel', 'url', 'number', 'date', 'month', 'week', 'time',
    'datetime-local', 'checkbox', 'radio'];
  if (!['input', 'textarea', 'select'].includes(tag) || (tag === 'input' && !allowedTypes.includes(type)))
    return { status: 'excluded', reason: 'unsupported_control' };
  const base = { status: 'read', tag, type, label: label.slice(0, 250), disabled: Boolean(element.disabled) };
  if (type === 'checkbox' || type === 'radio') return { ...base, checked: Boolean(element.checked) };
  const values = tag === 'select'
    ? [...element.selectedOptions].map(option => ({ label: option.label, value: option.value }))
    : element.value;
  const serialized = JSON.stringify(values);
  if (serialized.length > 20_000) return { status: 'excluded', reason: 'value_too_long' };
  if (/\b(?:Bearer|Basic)\s+[A-Za-z0-9+\/_=-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\b\d{3}-\d{2}-\d{4}\b/i.test(serialized))
    return { status: 'excluded', reason: 'sensitive_value' };
  const cardCandidates = type === 'tel' ? [] : serialized.match(/\b(?:[0-9][ -]?){12,18}[0-9]\b/g) || [];
  for (const candidate of cardCandidates) {
    const digits = candidate.replace(/\D/g, '');
    let sum = 0, double = false;
    for (let index = digits.length - 1; index >= 0; index--) {
      let digit = Number(digits[index]);
      if (double) { digit *= 2; if (digit > 9) digit -= 9; }
      sum += digit; double = !double;
    }
    if (sum % 10 === 0) return { status: 'excluded', reason: 'sensitive_value' };
  }
  const urls = serialized.match(/https?:[^\s"<>]+/g) || [];
  for (const raw of urls) {
    let url;
    try { url = new URL(raw); } catch { continue; }
    if (url.username || url.password
      || [...url.searchParams.keys()].some(key => /token|secret|password|auth|session|capability|signature|code|key|jwt|ticket/i.test(key))
      || /\/(?:auth|login|signin|reset|verify|refereedashboard|magiclink|authorconfirm)(?:\/|$)/i.test(url.pathname)
      || url.hash) return { status: 'excluded', reason: 'private_url' };
  }
  return tag === 'select' ? { ...base, selected_options: values } : { ...base, value: values };
}

export async function readApplicationForm({ page, refs, fieldRefs, origins }) {
  if (!Array.isArray(fieldRefs) || fieldRefs.length < 1 || fieldRefs.length > 100
    || fieldRefs.some(ref => typeof ref !== 'string' || ref.length > 100)
    || new Set(fieldRefs).size !== fieldRefs.length)
    fail('REVIEW_REFS', 'Supply one to one hundred unique visible field refs from the current snapshot.');
  const pageUrl = page.url(), selected = fieldRefs.map(ref => ({ ref, target: refs?.get(ref) }));
  if (selected.some(field => !field.target)) fail('STALE_REF', 'Reference is absent or stale. Take a fresh snapshot before reviewing saved values.');
  const fields = [];
  for (const { ref, target } of selected) {
    const { frame, locator } = target, frameUrl = frame.url();
    if (target.snapshotPageUrl !== pageUrl || target.snapshotUrl !== frameUrl)
      fail('STALE_REF', 'Page or frame no longer matches the current snapshot. Take a fresh snapshot before reviewing saved values.');
    await assertReviewContext(page, frame, pageUrl, frameUrl, origins);
    if (!await locator.isVisible().catch(() => false)
      || await locator.getAttribute('data-agentic-browser-ref').catch(() => null) !== ref)
      fail('STALE_REF', 'Reference is absent or stale. Take a fresh snapshot before reviewing saved values.');
    const field = await locator.evaluate(inspectReviewControl, SENSITIVE_FIELD.source);
    await assertReviewContext(page, frame, pageUrl, frameUrl, origins);
    fields.push({ ref, frame_url: safeUrl(frameUrl), ...field });
  }
  return { url: safeUrl(pageUrl), fields, changed: false,
    warning: 'Fresh visible saved application fields only. Excluded or absent values remain unverified.' };
}
