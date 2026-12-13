import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../src/common.mjs';

test('standalone checkout supplies its own browser host and installation paths', () => {
  assert.equal(ROOT, path.resolve(import.meta.dirname, '..'));
  assert.ok(fs.existsSync(path.join(ROOT, 'src/browser-host.mjs')));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/operations.md')));
  const setup = fs.readFileSync(path.join(ROOT, 'setup.mjs'), 'utf8');
  assert.ok(setup.includes('source=ROOT'));
  assert.equal(setup.includes("path.join(ROOT,'tools/agentic-browser')"), false);
});


test('configuration directory keeps its default or reuses an existing migration path', t => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-browser-layout-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const common = path.join(checkout, 'src/common.mjs');
  fs.mkdirSync(path.dirname(common));
  fs.copyFileSync(path.join(ROOT, 'src/common.mjs'), common);
  const script = 'import { CONFIG } from ' + JSON.stringify(pathToFileURL(common).href)
    + '; process.stdout.write(CONFIG);';
  for (const override of [undefined, '/fixture/existing config']) {
    const env = { ...process.env };
    delete env.AGENTIC_BROWSER_CONFIG_DIR;
    if (override) env.AGENTIC_BROWSER_CONFIG_DIR = override;
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' });
    assert.equal(result, override || path.join(os.homedir(), '.config/agentic-browser'));
  }
});
