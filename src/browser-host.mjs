#!/usr/bin/env node
/**
 * Long-running, local-only browser workstation.
 *
 * Starts:
 *   - Xvfb virtual display
 *   - Openbox window manager
 *   - Google Chrome (or Playwright Chromium fallback) with a persistent profile
 *     and localhost CDP
 *   - x11vnc on localhost
 *   - noVNC/websockify on localhost
 *
 * Tailscale Serve is configured separately to proxy the noVNC HTTP/WebSocket
 * endpoint. Neither VNC nor Chrome's debugging port listens on the LAN/tailnet.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const label = 'browser-host';
const env = (name, fallback) => process.env[`BROWSER_HOST_${name}`] || fallback;
const DISPLAY_NUMBER = Number(env('DISPLAY', '160'));
const DISPLAY = `:${DISPLAY_NUMBER}`;
const WIDTH = Number(env('WIDTH', '1440'));
const HEIGHT = Number(env('HEIGHT', '960'));
const VNC_PORT = Number(env('VNC_PORT', '15920'));
const NOVNC_PORT = Number(env('NOVNC_PORT', '16920'));
const CDP_PORT = Number(env('CDP_PORT', '19220'));
const START_URL = env('START_URL', 'about:blank');
const desktopDisplay = env('DESKTOP_DISPLAY', '');

const stateDir = env('STATE_DIR');
if (!stateDir || !path.isAbsolute(stateDir)) throw new Error('Supply an absolute browser state directory.');
const profileDir = path.join(stateDir, 'chromium-profile');
const xAuthority = path.join(stateDir, 'Xauthority');
const displaySocket = `/tmp/.X11-unix/X${DISPLAY_NUMBER}`;
const browserExecutable = env('EXECUTABLE', '') || (fs.existsSync('/usr/bin/google-chrome-stable')
  ? '/usr/bin/google-chrome-stable'
  : (await import('playwright')).chromium.executablePath());

fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
fs.chmodSync(stateDir, 0o700);
fs.chmodSync(profileDir, 0o700);
// Keep browser-managed passwords and payment autofill disabled in broker profiles.
const preferencesPath = path.join(profileDir, 'Default', 'Preferences');
const preferences = fs.existsSync(preferencesPath)
  ? JSON.parse(fs.readFileSync(preferencesPath, 'utf8')) : {};
preferences.credentials_enable_service = false;
preferences.profile = { ...preferences.profile, password_manager_enabled: false };
preferences.autofill = { ...preferences.autofill, credit_card_enabled: false };
fs.mkdirSync(path.dirname(preferencesPath), { recursive: true, mode: 0o700 });
fs.writeFileSync(preferencesPath, JSON.stringify(preferences), { mode: 0o600 });

if (!desktopDisplay) {
  const cookie = execFileSync('/usr/bin/mcookie', { encoding: 'utf8' }).trim();
  execFileSync('/usr/bin/xauth', ['-f', xAuthority, 'add', DISPLAY, '.', cookie]);
  fs.chmodSync(xAuthority, 0o600);
}

const childEnv = {
  ...process.env,
  DISPLAY: desktopDisplay || DISPLAY,
  XAUTHORITY: desktopDisplay ? env('DESKTOP_XAUTHORITY', path.join(os.homedir(), '.Xauthority')) : xAuthority,
};
const children = [];
let stopping = false;

function start(name, command, args, env = childEnv) {
  const child = spawn(command, args, {
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  children.push({ name, child });
  child.once('exit', (code, signal) => {
    if (stopping) return;
    console.error(
      `[${label}] ${name} exited unexpectedly ` +
        `(code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
    );
    void stop(1);
  });
  return child;
}

function waitForPort(port, timeoutMs = 15_000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - started >= timeoutMs) {
          reject(new Error(`Timed out waiting for localhost:${port}`));
        } else {
          setTimeout(attempt, 150);
        }
      });
    };
    attempt();
  });
}

function waitForFile(file, timeoutMs = 10_000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (fs.existsSync(file)) return resolve();
      if (Date.now() - started >= timeoutMs) {
        return reject(new Error(`Timed out waiting for ${file}`));
      }
      setTimeout(attempt, 100);
    };
    attempt();
  });
}

async function stop(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  for (const { child } of [...children].reverse()) {
    if (child.exitCode == null && child.signalCode == null) {
      child.kill('SIGTERM');
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 800));
  for (const { child } of [...children].reverse()) {
    if (child.exitCode == null && child.signalCode == null) {
      child.kill('SIGKILL');
    }
  }
  process.exit(exitCode);
}

process.on('SIGTERM', () => void stop(0));
process.on('SIGINT', () => void stop(0));

try {
  if (desktopDisplay) {
    if (!/^:\d+$/.test(desktopDisplay)) throw new Error('Expected a local X11 display.');
    execFileSync('/usr/bin/xdpyinfo', [], { env: childEnv, stdio: 'ignore', timeout: 3000 });
  } else {
    if (fs.existsSync(displaySocket)) {
      throw new Error(`${displaySocket} already exists; display ${DISPLAY} is in use`);
    }

    start('Xvfb', '/usr/bin/Xvfb', [
      DISPLAY,
      '-screen',
      '0',
      `${WIDTH}x${HEIGHT}x24`,
      '-nolisten',
      'tcp',
      '-auth',
      xAuthority,
    ]);
    await waitForFile(displaySocket);

    start('Openbox', '/usr/bin/openbox', []);
  }

  const chromeArgs = [
    `--user-data-dir=${profileDir}`,
    '--profile-directory=Default',
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--ozone-platform=x11',
    `--window-size=${WIDTH},${HEIGHT}`,
    '--window-position=0,0',
    '--lang=en-US',
    '--disable-features=Translate,MediaRouter',
  ];
  chromeArgs.push(START_URL);

  start('Chrome', browserExecutable, chromeArgs);
  await waitForPort(CDP_PORT, 25_000);

  if (!desktopDisplay) {
    start('x11vnc', '/usr/bin/x11vnc', [
      '-display',
      DISPLAY,
      '-auth',
      xAuthority,
      '-rfbport',
      String(VNC_PORT),
      '-localhost',
      '-forever',
      '-shared',
      '-nopw',
      '-repeat',
      '-noxdamage',
      '-quiet',
    ]);
    await waitForPort(VNC_PORT);

    start('noVNC', '/usr/bin/websockify', [
      '--web=/usr/share/novnc',
      `127.0.0.1:${NOVNC_PORT}`,
      `127.0.0.1:${VNC_PORT}`,
    ]);
    await waitForPort(NOVNC_PORT);
  }

  console.log(
    `[${label}] ready: display=${childEnv.DISPLAY}, ` +
      (desktopDisplay ? '' : `noVNC=http://127.0.0.1:${NOVNC_PORT}/vnc.html, `) +
      `CDP=http://127.0.0.1:${CDP_PORT}`,
  );
} catch (error) {
  console.error(`[${label}] startup failed: ${error.stack || error}`);
  await stop(1);
}

// Keep the supervisor alive; child exit handlers trigger shutdown.
await new Promise(() => {});
