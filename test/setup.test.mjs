import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_WEB_PORT, ROOT } from '../src/common.mjs';

function copyInstaller(source) {
  fs.mkdirSync(path.join(source, 'src'), { recursive: true });
  for (const file of ['setup.mjs', 'setup-local.mjs', 'src/common.mjs'])
    fs.copyFileSync(path.join(ROOT, file), path.join(source, file));
}

test('first-time service setup installs a loopback viewer without Tailscale', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-browser-setup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const source = path.join(home, 'checkout');
  copyInstaller(source);
  const commands = path.join(home, 'commands');
  fs.mkdirSync(commands);
  fs.writeFileSync(path.join(commands, 'systemctl'), `#!/bin/sh
if [ "$2" = is-active ]; then exit 3; fi
printf '%s\\n' "$*" >> "$HOME/systemctl.log"
`, { mode: 0o700 });
  fs.writeFileSync(path.join(commands, 'tailscale'), '#!/bin/sh\nexit 97\n', { mode: 0o700 });

  execFileSync(process.execPath, [path.join(source, 'setup.mjs')], {
    env: { HOME: home, PATH: commands },
  });

  const config = JSON.parse(fs.readFileSync(path.join(home, '.config/agentic-browser/config.json')));
  assert.equal(config.viewer_url, `http://127.0.0.1:${DEFAULT_WEB_PORT}/`);
  assert.match(fs.readFileSync(path.join(home, 'systemctl.log'), 'utf8'),
    /--user enable --now agentic-browser\.service/);
  const launchers = fs.readdirSync(path.join(home, '.local/bin'));
  assert.deepEqual(launchers.sort(), ['agentic-browser', 'agentic-browser-mcp', 'agentic-browser-tunnel']);
});

test('generated service passes systemd verification for a checkout with spaces, percent and dollar signs',
  { skip: !fs.existsSync('/usr/bin/systemd-analyze') }, t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-browser-systemd-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const source = path.join(home, 'checkout with spaces 50% $HOME');
    copyInstaller(source);
    fs.writeFileSync(path.join(source, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(source, 'src/daemon.mjs'), '// Synthetic service argument only.\n');
    const commands = path.join(home, 'commands');
    fs.mkdirSync(commands);
    fs.writeFileSync(path.join(commands, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });

    execFileSync(process.execPath, [path.join(source, 'setup.mjs')], {
      env: { HOME: home, PATH: commands },
    });
    const unit = path.join(home, '.config/systemd/user/agentic-browser.service');
    // Use systemd's actual parser, without loading or starting any live service.
    execFileSync('/usr/bin/systemd-analyze', ['--user', 'verify', unit], { encoding: 'utf8' });
    const directory = fs.readFileSync(unit, 'utf8').split('\n')
      .find(line => line.startsWith('WorkingDirectory='));
    assert.equal(directory, 'WorkingDirectory=' + source.replaceAll('%', '%%'));
  });

test('local setup isolates profiles and config and preserves existing local settings', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-browser-local-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'nested checkout '.repeat(9).trimEnd());
  const secondSource = path.join(root, 'separate-checkout');
  const initialize = checkout => {
    execFileSync(process.execPath, [path.join(checkout, 'setup-local.mjs')]);
  };
  const readPaths = (cwd, env = {}) => JSON.parse(execFileSync(process.execPath,
    ['--input-type=module', '-e', `
      import { CONFIG, PROFILE_ROOT, SOCKET, PERSONAL_SOCKET } from './src/common.mjs';
      console.log(JSON.stringify({ CONFIG, PROFILE_ROOT, SOCKET, PERSONAL_SOCKET }));
    `],
    { cwd, env, encoding: 'utf8' }));

  copyInstaller(source);
  copyInstaller(secondSource);
  initialize(source);
  initialize(secondSource);
  const locations = readPaths(source);
  assert.equal(locations.CONFIG, path.join(source, 'local/config'));
  assert.equal(locations.PROFILE_ROOT, path.join(source, 'local/profiles'));
  assert.notEqual(locations.SOCKET, readPaths(secondSource).SOCKET);
  assert.equal(path.dirname(locations.SOCKET), path.dirname(locations.PERSONAL_SOCKET));
  assert.ok(Buffer.byteLength(locations.SOCKET) < 108);
  for (const directory of [path.join(source, 'local'), locations.CONFIG, locations.PROFILE_ROOT])
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);

  const config = path.join(locations.CONFIG, 'config.json');
  fs.writeFileSync(config, '{"viewer_url":"http://127.0.0.1:19830/"}');
  initialize(source);
  assert.equal(JSON.parse(fs.readFileSync(config)).viewer_url, 'http://127.0.0.1:19830/');
  const explicitConfig = path.join(root, 'existing-config');
  assert.equal(readPaths(source, { AGENTIC_BROWSER_CONFIG_DIR: explicitConfig }).CONFIG, explicitConfig);
});
