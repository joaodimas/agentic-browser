import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { load, ROOT, fail } from './common.mjs';

export class DesktopIndex {
  constructor({ display, authority, pinsFile }) {
    this.env = { ...process.env, DISPLAY: display, XAUTHORITY: authority, GDK_BACKEND: 'x11', NO_AT_BRIDGE: '1' };
    this.pinsFile = pinsFile;
    this.pins = load(pinsFile, []);
    this.allocations = new Map();
    this.present = new Set();
    this.queue = Promise.resolve();
    this.formToken = crypto.randomBytes(32).toString('hex');
  }

  command(action, data) {
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/python3', [path.join(ROOT, 'src/xfce-workspaces.py'), action], {
        env: this.env, stdio: ['pipe', 'pipe', process.env.AGENTIC_BROWSER_TEST === '1' ? 'inherit' : 'ignore'],
      });
      let output = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      child.stdin.on('error', () => {});
      child.once('error', reject);
      child.once('close', code => {
        try {
          if (code !== 0) fail('DESKTOP_UNAVAILABLE', 'Xfce could not complete the workspace operation.');
          resolve(JSON.parse(output));
        } catch (error) { reject(error); }
      });
      child.stdin.end(JSON.stringify(data));
    });
  }

  serial(operation) {
    const pending = this.queue.catch(() => {}).then(operation);
    this.queue = pending;
    return pending;
  }

  async sync() {
    const allocated = [...this.allocations.values()];
    const pins = load(this.pinsFile, []);
    // A file edit must not take a numbered workspace away from a live owner.
    if (allocated.every(index => this.pins[index - 1]?.id === pins[index - 1]?.id)) this.pins = pins;
    this.present = new Set(await this.command('sync', { pins: this.pins, allocated }));
  }

  pinFor(lease) {
    const index = this.pins.findIndex(pin => pin.owner === lease.owner && (!pin.client || pin.client === lease.client));
    return index < 0 ? undefined : { ...this.pins[index], workspace: index + 1 };
  }

  watch() {
    const events = spawn('/usr/bin/python3', [path.join(ROOT, 'src/xfce-workspaces.py'), 'watch'], {
      env: this.env, stdio: ['ignore', 'pipe', 'ignore'],
    });
    // X11 reports several changes when a browser creates or closes a window.
    let timer;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        void this.serial(() => this.sync()).catch(() => console.error('Could not update the desktop workspaces.'));
      }, 100);
    };
    events.stdout.on('data', refresh);
    fs.watchFile(this.pinsFile, { interval: 2000 }, refresh);
    events.once('error', () => console.error('Could not watch the desktop workspaces.'));
    events.once('close', () => clearTimeout(timer));
    return () => {
      fs.unwatchFile(this.pinsFile, refresh);
      clearTimeout(timer);
      events.kill();
    };
  }

  place(record, page) {
    return this.serial(async () => {
      const marker = crypto.randomUUID();
      const title = await page.evaluate(marker => {
        const previous = document.title;
        document.title = marker;
        return previous;
      }, marker);
      try {
        const pin = this.pinFor(record.lease);
        const label = record.lease.task.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 60);
        const workspace = await this.command('place', {
          marker, label: pin?.label ?? `Agent - ${label}`, floor: this.pins.length + 1,
          allocated: [...this.allocations.values()], workspace: pin?.workspace ?? this.allocations.get(record.profile) ?? null,
        });
        this.allocations.set(record.profile, workspace);
      } finally {
        await page.evaluate(({ marker, title }) => {
          if (document.title === marker) document.title = title;
        }, { marker, title }).catch(() => {});
      }
    });
  }

  forget(profile) {
    this.allocations.delete(profile);
    void this.serial(() => this.sync()).catch(() => console.error('Could not tidy the desktop workspaces.'));
  }

  rows(profiles) {
    const status = p => p.browser === 'stopped' ? 'Stopped' : p.state === 'user_handoff' ? 'Sign-in requested' : 'Running';
    const pinned = this.pins.map(({ id, label, owner, client }, index) => {
      const workspace = index + 1;
      const task = owner && profiles.find(p => p.owner?.owner === owner && (!client || p.owner.client === client)
        && this.allocations.get(p.profile) === workspace);
      return { id, label, workspace, pinned: true, taskProfile: task?.profile,
        status: task ? status(task) : this.present.has(workspace) ? 'Running' : 'Available' };
    });
    const tasks = profiles.filter(p => p.owner && !pinned.some(pin => pin.taskProfile === p.profile)).map(p => ({
      id: p.profile, label: p.owner.task, workspace: this.allocations.get(p.profile),
      status: status(p),
      pinned: Boolean(p.permanent_pin),
    }));
    return [{ id: 'main', label: 'Main desktop', workspace: 0 }, ...pinned, ...tasks];
  }

  show(workspace) {
    return this.serial(() => this.command('show', { index: workspace }));
  }
}

const html = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

export function desktopPage(rows, token, otherBrowsers, focused) {
  const title = focused ? focused.label : 'Browser desktops';
  const row = ({ id, label, status, workspace, pinned }) => `<li><div><strong>${html(label)}</strong>${status ?
    `<small>${pinned ? 'Pinned · ' : ''}${html(status)}</small>` : ''}</div>${Number.isInteger(workspace) ?
    `<form method="post" action="/desktop/${html(id)}"><input type="hidden" name="token" value="${token}"><button>Open desktop</button></form>` : ''}</li>`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${html(title)}</title><style>
:root{color-scheme:light dark;font:16px system-ui;--line:light-dark(#d6dce4,#414751);--muted:light-dark(#48576a,#bdc9d8)}
body{max-width:43rem;margin:3rem auto;padding:0 1.25rem}h1{font-size:2rem;margin:1rem 0 1.25rem}
ul{list-style:none;padding:0;border-top:1px solid var(--line)}li{border-bottom:1px solid var(--line);padding:1rem 0;display:flex;gap:1rem;justify-content:space-between;align-items:center}
small{display:block;color:var(--muted);margin-top:.25rem}button{font:inherit;padding:.45rem .7rem;cursor:pointer;white-space:nowrap}p{color:var(--muted)}
</style><main>${focused ? '<a href="/">All desktops</a>' : ''}<h1>${html(title)}</h1>
<ul>${(focused ? [focused] : rows).map(row).join('')}</ul>
${focused ? '' : `<p><a href="${html(otherBrowsers)}">Other browser profiles</a></p>`}</main></html>`;
}
