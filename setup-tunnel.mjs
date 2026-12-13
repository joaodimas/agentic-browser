#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {CONFIG,load} from './src/common.mjs';

// Install only. Start after the task-owned native runtime has been stopped;
// this installer never adopts or restarts another active runtime.
const connection=load(path.join(CONFIG,'chatgpt-connection.json'),{});
if(!/^tunnel_[a-zA-Z0-9]+$/.test(connection.tunnel_id||''))throw Error('Create and verify the intended private tunnel first.');
if(!fs.existsSync(path.join(CONFIG,'tunnel-runtime.cred')))throw Error('Encrypted runtime credential missing.');
const launcher=path.join(os.homedir(),'.local/bin/agentic-browser-tunnel');
if(!fs.existsSync(launcher))throw Error('Install the agentic-browser launchers first.');
const unit=path.join(os.homedir(),'.config/systemd/user/agentic-browser-tunnel.service');
const profiles=path.join(CONFIG,'tunnel-profiles');
const profilesArgument=JSON.stringify(profiles.replaceAll('%','%%').replaceAll('$','$$'));
const mcp=`/usr/bin/env AGENTIC_BROWSER_CLIENT=chatgpt ${path.join(os.homedir(),'.local/bin/agentic-browser-mcp')}`;
const body=`[Unit]
Description=Private agentic-browser Secure MCP Tunnel
After=network-online.target agentic-browser.service
Wants=network-online.target agentic-browser.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${launcher} runtimes connect --alias agentic-browser-chatgpt --tunnel-id ${connection.tunnel_id} --profile agentic-browser-chatgpt --profile-dir ${profilesArgument} --runtime-api-key env:CONTROL_PLANE_API_KEY --mcp-command "${mcp}"
ExecStop=${launcher} runtimes stop agentic-browser-chatgpt
TimeoutStartSec=90
TimeoutStopSec=30
KillMode=control-group
UMask=0077
LimitCORE=0

[Install]
WantedBy=default.target
`;
if(fs.existsSync(unit)&&!fs.readFileSync(unit,'utf8').includes(launcher+' runtimes connect --alias agentic-browser-chatgpt'))throw Error('Preserve the unrelated existing tunnel unit.');
const state=execFileSync('systemctl',['--user','show','agentic-browser-tunnel.service','-p','ActiveState','--value'],{encoding:'utf8'}).trim();
if(state==='active'&&fs.readFileSync(unit,'utf8')!==body)throw Error('Active tunnel unit differs; finish owned calls before updating it.');
fs.writeFileSync(unit,body,{mode:0o600});fs.chmodSync(unit,0o600);
execFileSync('systemctl',['--user','daemon-reload']);
console.log('Private tunnel unit installed only. Stop only the owned alias, then enable --now agentic-browser-tunnel.service and verify native runtime health.');
