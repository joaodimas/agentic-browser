# Agentic Browser

A Linux browser broker for agents. MCP and CLI clients share the same task-owned
tabs, persistent Chrome profiles, screenshots, uploads, downloads, and human
sign-in handoffs.

## First-time setup

For an agent setting this up for a new user, begin with a fresh clone and run
the commands as that user. Use Node.js 22 or newer. On Debian or Ubuntu, install
the browser host dependencies:

```sh
sudo apt-get update
sudo apt-get install xvfb openbox xauth x11vnc novnc websockify x11-utils util-linux
npm ci
npm run setup:local
```

The broker uses Google Chrome Stable if it finds it at
`/usr/bin/google-chrome-stable`. Otherwise, install Playwright Chromium and its
Linux dependencies with `npx playwright install --with-deps chromium`.

Start the broker in a terminal and leave it running:

```sh
npm start
```

In a second terminal, run `node src/cli.mjs inventory` from the checkout.
A fresh install should report an empty profile list and a viewer at
`http://127.0.0.1:19830/`. For a systemd user service and launchers instead, use
`node setup.mjs` from a permanent checkout, then run
`"$HOME/.local/bin/agentic-browser" inventory`. Choose one startup method.

## Verify an agent can browse

Configure an MCP stdio server named `agentic_browser`. Set its command to the
absolute path of Node and its first argument to the absolute path of
`src/mcp.mjs` in the checkout. For a service install, the launcher
`~/.local/bin/agentic-browser-mcp` can serve as the command. Set
`AGENTIC_BROWSER_CLIENT` to a distinct label for each MCP client.

1. Call `browser_inventory` from the configured client.
2. Call `browser_acquire` with a new profile such as `smoke-test`, a stable
   `owner` such as `first-install`, and a short task description.
3. Call `browser_new_tab` with `url: "https://example.com/"`, then
   `browser_snapshot` with the returned `tab_id`. Verify the snapshot contains
   readable page text and visible control references; a URL or running process
   alone does not verify rendering. Reuse the same profile and owner on each call.
4. Call `browser_release` for that profile and owner.

Supply `origins` only when the task needs a restricted browser. To let a
page load approved third-party resources while keeping navigation restricted,
set [`embedded_origins`](docs/operations.md#scoped-page-resources) on a fresh
task. Verify both lists in the result. For a new isolated task, the owner
can instead approve [public HTTPS rendering](docs/operations.md#owner-approved-public-https-rendering)
once. This lets Chrome load public page dependencies while agent navigation,
reading and control stay restricted. For tasks that also need to follow
public links or sign-in redirects, the owner can grant [public HTTPS navigation](docs/operations.md#owner-approved-public-https-navigation)
to a fresh, dedicated session. Human verification stays in the viewer.

The same workflow works from the CLI. Run `node src/cli.mjs help` for syntax.
The [operations guide](docs/operations.md) has client registration commands and
examples of navigation, capture, upload, and handoff.

## Sign-in and local configuration

For a user-authorized sign-in, open the HTTPS site in the owned tab. Use
`browser_fill` for a password or one-time code, or use an optional credential
helper to keep the value out of tool arguments. If the user needs to take over,
call `browser_handoff`, share the private viewer link, and resume when they finish.

The setup command creates `local/` with user-only permissions. A fresh install
starts with empty Chrome profiles. Sign in using your own accounts through the
private viewer.

- `local/config/` holds your settings, private runbooks, and optional encrypted
  credentials. Use your local vault or system credential store for reusable keys.
- `local/browser.mjs` is an optional adapter for your machine and workflows.
- `local/profiles/` holds Chrome data, cookies, and downloads. Share the tracked
  source files or release ZIP. Keep this directory and the rest of `local/` private.

You can give a setup agent this prompt from the checkout:

> Follow the first-time setup and verify a rendered page. Keep my machine
> settings, account details, and workflow files in the ignored `local/`
> directory. Use placeholders in example files, keep real keys in my local
> credential store, and let me enter sign-ins and MFA in the private viewer.

See the [local extensions](docs/operations.md#optional-machine-setup) and
[private viewer](docs/operations.md#private-viewer) instructions as needed.

For an existing installation, reuse its directories by setting the relevant
environment variables consistently for the broker, CLI, and MCP client:

- `AGENTIC_BROWSER_CONFIG_DIR`: configuration directory. The default is
  `local/config/` after local setup and `~/.config/agentic-browser` otherwise.
- `AGENTIC_BROWSER_PROFILE_DIR`: browser profile directory. The default is
  `local/profiles/` after local setup and `~/.local/share/agentic-browser` otherwise.
- `AGENTIC_BROWSER_STATE_DIR`: existing broker and client state directory.
- `AGENTIC_BROWSER_TUNNEL_CREDENTIAL_FILE`: encrypted tunnel credential.
  The default is `tunnel-runtime.cred` inside the configuration directory.
- `AGENTIC_BROWSER_TUNNEL_CREDENTIAL_NAME`: name used to encrypt that credential;
  defaults to `agentic-browser-tunnel`.

These settings select existing files; they do not move profiles or vault data.

## Tests

```sh
npm test
node test/integration.mjs
node test/personal-integration.mjs
```

The integration scripts use disposable browsers and synthetic pages.
