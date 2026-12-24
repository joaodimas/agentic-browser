#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { BrowserClient } from './client.mjs';
import { CONFIG, load, name, rpc, PERSONAL_SOCKET } from './common.mjs';
import { previewCleanup } from './cleanup.mjs';
import { loadLocalSetup } from './local-setup.mjs';
const raw=process.argv.slice(2),flags={};
const args=[];
for(let i=0;i<raw.length;i++){
  if(['--client','--owner','--json','--output'].includes(raw[i])){flags[raw[i].slice(2)]=raw[++i];}
  else args.push(raw[i]);
}
const [operation,profile]=args;
const { cliOperations = {}, operations: brokerOperations = {} } = await loadLocalSetup();
const localOperationNames = [...Object.keys(brokerOperations), ...Object.keys(cliOperations)];
if(!operation||operation==='help'||operation==='--help'){
  console.log(`agentic-browser inventory\nagentic-browser cleanup --dry-run\nagentic-browser acquire PROFILE --client CLIENT --owner TASK --json '{"task":"Read authorized documents"}'\nagentic-browser acquire PROFILE --client CLIENT --owner TASK --json '{"task":"Read authorized page","origins":["https://page.example"],"embedded_origins":["https://assets.example"]}'\nagentic-browser acquire PROFILE --client CLIENT --owner TASK --json '{"task":"Read approved page","origins":["https://page.example"],"page_resources":"public_https"}' (new isolated broker with one matching operator grant)\nagentic-browser acquire PROFILE --client CLIENT --owner TASK --json '{"task":"Read a public sign-in page","navigation":"public_https","page_resources":"public_https"}' (fresh owner-authorized isolated public-web session only)\nagentic-browser tabs|snapshot|review_form|navigate|click|click_at|fill|credential_fill|card_fill|upload|press|select|scroll|downloads|artifact PROFILE --client CLIENT --owner TASK --json '{...}'\nagentic-browser screenshot PROFILE --client CLIENT --owner TASK --json '{"tab_id":"..."}' --output PRIVATE.png\nagentic-browser click_at PROFILE --client CLIENT --owner TASK --json '{\"tab_id\":\"...\",\"capture_id\":\"...\",\"x\":100,\"y\":100}'\nagentic-browser handoff PROFILE --client CLIENT --owner TASK [--json '{"to_client":"claude"}']\nagentic-browser heartbeat|resume|release PROFILE --client CLIENT --owner TASK\nagentic-browser pin PROFILE --client CLIENT --owner TASK --json '{"reason":"SHORT PURPOSE"}'\nagentic-browser unpin PROFILE --client CLIENT --owner TASK\n\nUse a stable, task-specific --owner. Human MFA handoffs stay open until resumed or explicitly ended. Use fill to enter a password or one-time code directly. Credential and code helpers are optional. Credential matching supports saved base-domain, host and exact modes; a user_approved_override naming the item_id and exact origin requires explicit user approval for that credential/destination and lasts one call. Existing portal services are not adopted. MCP entrypoint: agentic-browser-mcp. See the agentic-browser README for authorization and connection instructions.${localOperationNames.length ? '\nLocal operations: ' + localOperationNames.join(', ') : ''}`);process.exit(0);
}
try{
  const clientName=flags.client||process.env.AGENTIC_BROWSER_CLIENT||'local';
  const owner=flags.owner||process.env.AGENTIC_BROWSER_OWNER||process.env.CODEX_THREAD_ID||process.env.CLAUDE_SESSION_ID;
  if(operation==='cleanup'){
    if(profile!=='--dry-run'||args.length!==2||flags.json||flags.output)throw Error('Use agentic-browser cleanup --dry-run.');
    const config=load(path.join(CONFIG,'config.json'),{});
    const report = await previewCleanup(rpc,name(clientName),config.cleanup_protected_profiles);
    try { report.personal = await rpc({ operation: 'cleanup_preview' }, PERSONAL_SOCKET); }
    catch (error) { if (error.code !== 'BROKER_UNAVAILABLE') throw error; }
    console.log(JSON.stringify(report,null,2));
  } else {
    if(operation!=='inventory'&&!owner)throw Error('Supply --owner with a stable task/thread ID.');
    const client=new BrowserClient({client:clientName,owner});
    const body=flags.json?JSON.parse(flags.json):{};
    if(Object.keys(body).some(k=>['token','operation','client','owner','profile'].includes(k)))throw Error('Reserved field in --json.');
    const result=Object.hasOwn(cliOperations, operation)
      ? await cliOperations[operation](client,{...body,profile})
      : await client.call(operation,{...body,profile});
    if(result?.base64){
      if(!flags.output)throw Error('Binary output requires --output; base64 is never printed.');
      const fd=fs.openSync(flags.output,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL,0o600);
      fs.writeFileSync(fd,Buffer.from(result.base64,'base64'));fs.closeSync(fd);
      const {base64,...metadata}=result;console.log(JSON.stringify({...metadata,output:flags.output},null,2));
    }else console.log(JSON.stringify(result,null,2));
  }
}catch(e){console.error(JSON.stringify({error:e.code||'CLIENT_ERROR',message:e.code?e.message:'Invalid arguments or client request failed; inspect helper status.'}));process.exitCode=1;}
