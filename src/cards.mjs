import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fail, VAULT_BRIDGE_DIR } from './common.mjs';

const exec = promisify(execFile);
export function redactCardSecrets(text, secrets) {
  let result=text;
  for (const value of secrets || []) {
    const pattern=value.length>=13 ? value.split('').join('[\\s-]*') : value;
    result=result.replace(new RegExp('(?<!\\d)'+pattern+'(?!\\d)','g'),'[REDACTED]');
  }
  return result;
}
export async function fillSavedCard({ item_id, expected_last_four, origin, url, currentUrl, fields, resolveItem, rememberSecrets }) {
  if (!/^[a-f0-9-]{36}$/.test(item_id) || !/^\d{4}$/.test(expected_last_four)) fail('INVALID_CARD', 'Saved card ID and expected last four are required.');
  const destination = new URL(url);
  if (destination.protocol !== 'https:' || destination.origin !== origin || destination.username || destination.password) fail('CARD_ORIGIN', 'Use the exact approved HTTPS payment frame.');
  for (const key of ['number',...(fields.expiry ? ['expiry'] : ['month','year']),'cvv']) {
    const field = fields[key];
    if (!field || !await field.isVisible()) fail('CARD_FORM', 'All card fields must be visible and freshly referenced.');
    const tag = await field.evaluate(el => el.tagName);
    if (!['INPUT','SELECT'].includes(tag) || (['number','cvv'].includes(key) && tag !== 'INPUT')) fail('CARD_FORM', 'Invalid payment field.');
  }
  if (!resolveItem && !VAULT_BRIDGE_DIR)
    fail('VAULT_UNAVAILABLE', 'Set AGENTIC_BROWSER_VAULT_BRIDGE_DIR in the broker environment to enable saved vault fills.');
  let card;
  try {
    if (resolveItem) card = await resolveItem(item_id);
    else {
      const { stdout } = await exec('python3', ['-c', "import sys,json\nsys.path.insert(0,sys.argv[1])\nfrom bridge import get_item\ni=get_item(sys.argv[2]);print(json.dumps(i.get('card') or {}))", VAULT_BRIDGE_DIR, item_id], { maxBuffer: 16*1024, timeout: 20000 });
      card = JSON.parse(stdout);
    }
  } catch { fail('VAULT_UNAVAILABLE', 'Saved card unavailable or vault locked; no card details returned.'); }
  const number = String(card.number || '').replace(/[ -]/g, '');
  if (!/^\d{13,19}$/.test(number) || number.slice(-4) !== expected_last_four || !/^\d{3,4}$/.test(String(card.code || '')) || !/^(0?[1-9]|1[0-2])$/.test(String(card.expMonth || '')) || !/^20\d\d$/.test(String(card.expYear || ''))) fail('CARD_IDENTITY', 'Saved card does not match the requested identity or is incomplete.');
  // Recheck after vault lookup and before every write. No submission controls
  // are accepted here; saving/authorization remains a separate browser action.
  const check = () => { if (currentUrl() !== url) fail('CARD_ORIGIN', 'Payment frame changed; stop and inspect.'); };
  const set = async (field, value, alternate) => {
    check();
    if (await field.evaluate(el => el.tagName) === 'SELECT') {
      try { await field.selectOption({ value }); }
      catch { if (!alternate) fail('CARD_FORM', 'Expiry option unavailable.'); await field.selectOption({ value: alternate }); }
    } else await field.fill(value);
  };
  try {
    rememberSecrets?.([number,String(card.code)]);
    await set(fields.number, number);
    if (fields.expiry) await set(fields.expiry, String(card.expMonth).padStart(2,'0')+'/'+String(card.expYear).slice(-2));
    else {
      await set(fields.month, String(card.expMonth).padStart(2,'0'), String(Number(card.expMonth)));
      await set(fields.year, String(card.expYear), String(card.expYear).slice(-2));
    }
    await set(fields.cvv, String(card.code));
    if (fields.name && card.cardholderName) await set(fields.name, card.cardholderName);
  } catch (e) { if (e?.code) throw e; fail('CARD_FORM', 'Card filling failed; inspect the masked form before continuing.'); }
  card = null;
  return { filled: true, submitted: false, last_four: expected_last_four, instruction: 'Card filled internally. Verify merchant, amount and recurring scope before a separately authorized submission.' };
}
