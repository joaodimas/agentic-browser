#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import { configDirectory } from './common.mjs';

// Only ciphertext is persisted. The official client receives the decrypted
// tunnel-only runtime key through its process environment, never argv/logs.
export async function runTunnel(args,{env=process.env,decrypt=spawnSync,launch=spawn,home=os.homedir()}={}){
  if(args.some(a=>/log[.-]http-raw-unsafe|^sk-[A-Za-z0-9_-]{20,}|^--admin-key/.test(a)))throw Error('Unsafe secret/logging argument refused.');
  const encrypted=env.AGENTIC_BROWSER_TUNNEL_CREDENTIAL_FILE || path.join(configDirectory(env, home),'tunnel-runtime.cred');
  const credentialName=env.AGENTIC_BROWSER_TUNNEL_CREDENTIAL_NAME || 'agentic-browser-tunnel';
  const result=decrypt('systemd-creds',['decrypt','--user','--name='+credentialName,encrypted,'-'],{maxBuffer:64*1024,stdio:['ignore','pipe','pipe']});
  if(result.status!==0||!result.stdout||!/^sk-[A-Za-z0-9_-]{30,}$/.test(result.stdout.toString().trim()))throw Error('Encrypted tunnel runtime credential unavailable.');
  const childEnv={...env};
  for(const key of Object.keys(childEnv))if(/^(OPENAI_|AZURE_OPENAI_|CONTROL_PLANE_|MCP_|HARPOON_|TUNNEL_CLIENT_|CODEX_THREAD_ID$|CODEX_SESSION_ID$|CLAUDE_SESSION_ID$|AGENTIC_BROWSER_OWNER$)/.test(key))delete childEnv[key];
  childEnv.CODEX_HOME=path.join(home,'.codex');
  childEnv.CONTROL_PLANE_API_KEY=result.stdout.toString().trim();
  childEnv.LOG_HTTP_RAW_UNSAFE='false';
  let child;
  try{child=launch(path.join(home,'.local/bin/tunnel-client'),args,{env:childEnv,stdio:'inherit'});}
  finally{delete childEnv.CONTROL_PLANE_API_KEY;result.stdout.fill(0);}
  const forward=signal=>child.kill(signal);
  const term=()=>forward('SIGTERM'),interrupt=()=>forward('SIGINT');
  process.on('SIGTERM',term);process.on('SIGINT',interrupt);
  try{return await new Promise((resolve,reject)=>{child.once('error',()=>reject(Error('Tunnel client could not start.')));child.once('exit',code=>resolve(code??1));});}
  finally{process.removeListener('SIGTERM',term);process.removeListener('SIGINT',interrupt);}
}
const entry=process.argv[1]?fs.realpathSync(process.argv[1]):null;
if(entry===import.meta.filename){try{process.exitCode=await runTunnel(process.argv.slice(2));}catch{console.error('Tunnel command failed. Inspect the encrypted credential and private runtime status; no raw exception or secret was logged.');process.exitCode=1;}}
