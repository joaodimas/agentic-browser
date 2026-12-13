#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { ROOT, CONFIG, STATE, PROFILE_ROOT, DEFAULT_WEB_PORT, privateDir, save, load, rpc } from './src/common.mjs';

const flags = process.argv.slice(2);
if (flags.some(flag => flag !== '--tailnet') || flags.length > 1)
  throw new Error('Usage: node setup.mjs [--tailnet]');
const tailnetRequested = flags.includes('--tailnet');

const source=ROOT,bin=path.join(os.homedir(),'.local/bin'),units=path.join(os.homedir(),'.config/systemd/user');
const run=(cmd,args,env)=>execFileSync(cmd,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],env:env||process.env});
privateDir(CONFIG);privateDir(STATE);privateDir(PROFILE_ROOT);fs.mkdirSync(bin,{recursive:true});fs.mkdirSync(units,{recursive:true});
const previous=load(path.join(CONFIG,'config.json'),{});
const active=()=>{try{return run('systemctl',['--user','is-active','agentic-browser.service']).trim()==='active';}catch{return false;}};
const digest=crypto.createHash('sha256');
for(const file of fs.readdirSync(path.join(source,'src')).filter(f=>f.endsWith('.mjs')).sort())digest.update(fs.readFileSync(path.join(source,'src',file)));
const sourceHash=digest.digest('hex');
let restart=false;
if(active()&&previous.source_sha256!==sourceHash){
  const status=await rpc({operation:'inventory'});
  if(status.profiles.some(p=>p.owner||p.browser==='running'))throw Error('Helper has an active task/handoff; release it before installing a changed broker. Existing tasks were preserved.');
  restart=true;
}
const tailnetPort = 8452;
const loopback = `http://127.0.0.1:${DEFAULT_WEB_PORT}`;
let viewerUrl = previous.viewer_url || loopback + '/';
if (tailnetRequested) {
  const tailscale = JSON.parse(run('tailscale', ['serve', 'status', '--json']));
  for (const [host, web] of Object.entries(tailscale.Web || {})) {
    if (host.endsWith(':' + tailnetPort) && (web.Handlers?.['/']?.Proxy !== loopback || tailscale.AllowFunnel?.[host]))
      throw new Error('The selected Tailnet viewer port already belongs to another route or Funnel.');
  }
  if (tailscale.TCP?.[tailnetPort] && !tailscale.TCP[tailnetPort].HTTPS)
    throw new Error('The selected Tailnet viewer port belongs to TCP forwarding.');
  const status = JSON.parse(run('tailscale', ['status', '--json']));
  const dns = status.Self?.DNSName?.replace(/\.$/, '');
  if (!dns) throw new Error('Tailnet DNS identity unavailable.');
  viewerUrl = `https://${dns}:${tailnetPort}/`;
}
const shellQuote=s=>"'"+s.replaceAll("'","'\\''")+"'";
for(const [name,file] of [['agentic-browser','cli.mjs'],['agentic-browser-mcp','mcp.mjs'],['agentic-browser-tunnel','tunnel.mjs']]){
  const target=path.join(bin,name),content=`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(path.join(source,'src',file))} "$@"\n`;
  if(fs.existsSync(target)&&!fs.readFileSync(target,'utf8').includes(path.join(source,'src',file)))throw Error(`Refusing to replace unrelated ${name}`);
  fs.writeFileSync(target,content,{mode:0o755});fs.chmodSync(target,0o755);
}
const unitPath = value => JSON.stringify(value.replaceAll('%', '%%').replaceAll('$', '$$'));
// WorkingDirectory is a scalar path, not an ExecStart argument: quotes and
// dollar signs are literal there, while percent specifiers still need escaping.
const workingDirectory = source.replaceAll('%', '%%');
const service=path.join(units,'agentic-browser.service');
const content=`[Unit]\nDescription=Shared agent browser broker (on-demand browser profiles)\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nWorkingDirectory=${workingDirectory}\nExecStart=${unitPath(process.execPath)} ${unitPath(path.join(source, 'src/daemon.mjs'))}\nRestart=on-failure\nRestartSec=3\nTimeoutStopSec=20\nKillMode=control-group\nUMask=0077\nLimitCORE=0\nNoNewPrivileges=true\nEnvironment=NODE_ENV=production\nMemoryHigh=1536M\n\n[Install]\nWantedBy=default.target\n`;
if(fs.existsSync(service)&&!fs.readFileSync(service,'utf8').includes(source+'/src/daemon.mjs'))throw Error('Refusing to replace unrelated agentic-browser service.');
if(fs.existsSync(service)&&fs.readFileSync(service,'utf8')!==content&&active()&&!restart)throw Error('Broker unit changed while active; release owned tasks before updating it.');
fs.writeFileSync(service,content,{mode:0o600});
run('systemctl',['--user','daemon-reload']);
if (tailnetRequested) run('tailscale', ['serve', '--bg', '--yes', '--https=' + tailnetPort, loopback]);
save(path.join(CONFIG, 'config.json'), { ...previous, viewer_url: viewerUrl, source_dir: source,
  web_port: DEFAULT_WEB_PORT, source_sha256: sourceHash });
run('systemctl',['--user','enable','--now','agentic-browser.service']);
if(restart)run('systemctl',['--user','restart','agentic-browser.service']);
const readme=path.join(PROFILE_ROOT,'README.md');
if(fs.existsSync(readme)&&!fs.lstatSync(readme).isSymbolicLink())throw Error('Common README already exists; preserve it.');
if(!fs.existsSync(readme))fs.symlinkSync(path.join(ROOT,'docs/operations.md'),readme);
console.log('Broker installed. Viewer: ' + viewerUrl);
