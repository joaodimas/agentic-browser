// Real Chrome + MCP test against a synthetic local page. No personal portal or vault.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BrowserClient } from '../src/client.mjs';
import { rpc } from '../src/common.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agentic-browser-integration-'));
const fixture=http.createServer((req,res)=>{
  if(req.url==='/shadow-fixture'){
    res.setHeader('Content-Type','text/html');return res.end(`<h1>Shadow fixture</h1><div id="host"></div><script>const root=document.getElementById('host').attachShadow({mode:'open'});root.innerHTML='<label>Shadow email<input type="email" value="SHADOW-INPUT-SECRET"></label><label>Shadow password<input type="password" value="SHADOW-PASSWORD-SECRET"></label><label>Recurring scope<input type="checkbox" checked></label><div contenteditable="true">SHADOW-EDITABLE-SECRET</div><span style="display:none">SHADOW-HIDDEN-SECRET</span><button>Shadow action</button><p id="result">Not clicked</p>';root.querySelector('button').onclick=()=>root.getElementById('result').textContent='Shadow clicked';</script>`);
  }
  if(req.url==='/editor-fixture'){
    res.setHeader('Content-Type','text/html');return res.end(`<!doctype html><h1>Rich editor fixture</h1><div contenteditable="true" aria-label="Draft">old draft</div><button id="send">Send draft</button><pre id="result">Pending</pre><script>
      const editor=document.querySelector('[contenteditable]'),result=document.getElementById('result');
      let model='',keyboardInput=false,submissions=0;
      editor.addEventListener('keydown',event=>{keyboardInput=true;if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();submissions++;result.textContent='Unexpected submit';}});
      editor.addEventListener('input',()=>{if(keyboardInput)model=editor.innerText;keyboardInput=false;});
      document.getElementById('send').onclick=()=>{submissions++;result.textContent=JSON.stringify({model,submissions});};
    </script>`);
  }
  if(req.url==='/point-fixture'){res.setHeader('Content-Type','text/html');return res.end('<!doctype html><a href="/download" download>Download fixture PDF</a><p id="result">Not selected</p><div style="position:fixed;right:30px;bottom:30px;width:20px;height:20px;background:blue" onclick="document.getElementById(\'result\').textContent=\'Point chosen\'">+</div>');}
  if(req.url==='/picker-fixture'){res.setHeader('Content-Type','text/html');return res.end(`<button type="button" onclick="document.getElementById('attachment').click()">Browse PDF</button><input id="attachment" type="file" hidden onchange="document.getElementById('result').textContent='Attached: '+this.files[0].name"><p id="result"></p>`);}
  if(req.url==='/default-picker-fixture'){res.setHeader('Content-Type','text/html');return res.end(`<button onclick="document.getElementById('attachment').click()">Browse document</button><input id="attachment" type="file" hidden onchange="document.getElementById('result').textContent='Attached: '+this.files[0].name"><p id="result"></p>`);}
  if(req.url==='/submit-fixture'){res.setHeader('Content-Type','text/html');return res.end(`<form onsubmit="event.preventDefault();document.getElementById('result').textContent='Submitted'"><button>Submit form</button></form><p id="result">Not submitted</p>`);}
  if(req.url==='/upload-fixture'){res.setHeader('Content-Type','text/html');return res.end(`<label>Attachment<input type="file" onchange="document.getElementById('result').textContent='Attached: '+this.files[0].name"></label><p id="result"></p>`);}
  if (req.url === '/direct-login-fixture') {
    res.setHeader('Content-Type', 'text/html');
    return res.end('<label>Password<input id="direct-password" type="password"></label>'
      + '<label>One-time code<input id="direct-code" autocomplete="one-time-code"></label>'
      + '<label>Card number<input name="card-number"></label>'
      + '<button type="button" id="check-login-fields">Check entered fields</button><p id="login-result"></p>'
      + '<script>document.getElementById("check-login-fields").onclick = () => {'
      + 'const ok = document.getElementById("direct-password").value === "TEST-DIRECT-PASSWORD"'
      + ' && document.getElementById("direct-code").value === "742691";'
      + 'document.getElementById("login-result").textContent = ok ? "Fixture fields matched" : "Fixture fields mismatched";'
      + '};</script>');
  }
  if(req.url==='/download'){res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition','attachment; filename="../../fixture.pdf"');return res.end('%PDF-1.4\nSynthetic test only.\n%%EOF');}
  if(req.url==='/redirect'){res.writeHead(302,{Location:'https://undeclared.invalid/'});return res.end();}
  if(req.url==='/child'){res.setHeader('Content-Type','text/html');return res.end('<button>Child frame control</button>');}
  res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Synthetic browser test</title><h1>Fixture ready</h1><label>Search<input id="search"></label><label>Password<input type="password" value="FAKE-PASSWORD"></label><div style="display:none">HIDDEN-SECRET</div><div contenteditable="true">EDITABLE-SECRET</div><button onclick="document.getElementById(\'result\').textContent=\'Clicked successfully\'">Show result</button><p id="result"></p><div role="option" onclick="document.getElementById(\'result\').textContent=\'Option chosen\'">Choose fixture option</div><div role="menuitem" onclick="document.getElementById(\'result\').textContent=\'Menu chosen\'">Open fixture menu action</div><a href="/download" download>Download fixture PDF</a><iframe src="/child"></iframe>');
});await new Promise(r=>fixture.listen(0,'127.0.0.1',r));const origin=`http://127.0.0.1:${fixture.address().port}`;
const env={...process.env,AGENTIC_BROWSER_STATE_DIR:path.join(root,'state'),AGENTIC_BROWSER_PROFILE_DIR:path.join(root,'profiles'),AGENTIC_BROWSER_WEB_PORT:'19819',AGENTIC_BROWSER_TEST:'1',AGENTIC_BROWSER_LOCAL_SETUP:'0'};
const daemon=spawn(process.execPath,[path.resolve('src/daemon.mjs')],{env,stdio:['ignore','pipe','pipe']});let log='';daemon.stdout.on('data',d=>log+=d);daemon.stderr.on('data',d=>log+=d);
const socket=path.join(root,'state/broker.sock'),request=b=>rpc(b,socket),client=new BrowserClient({client:'test-agent',owner:'integration',state:path.join(root,'clients'),request});
async function checkDirectSignIn(call, tabId) {
  const tab = { profile: 'fixture', tab_id: tabId };
  await call('navigate', { ...tab, url: origin + '/direct-login-fixture' });
  const before = await call('snapshot', tab);
  const ref = label => before.frames[0].controls.find(control => control.label === label).ref;
  const values = [['Password', 'TEST-DIRECT-PASSWORD'], ['One-time code', '742691']];
  for (const [label, text] of values) {
    assert.deepEqual(await call('fill', { ...tab, ref: ref(label), text }), { filled: true });
  }
  await call('click', { ...tab, ref: ref('Check entered fields') });
  const after = await call('snapshot', tab);
  assert.match(after.frames[0].text, /Fixture fields matched/);
  const audit = fs.readFileSync(path.join(root, 'state/audit.jsonl'), 'utf8');
  for (const [, value] of values) {
    assert.equal(JSON.stringify(after).includes(value), false);
    assert.equal(audit.includes(value), false);
  }
  return after.frames[0].controls.find(control => control.label === 'Card number').ref;
}
let mcp,transport;
try{
  for(let i=0;i<100;i++){try{await request({operation:'inventory'});break;}catch{await new Promise(r=>setTimeout(r,100));}}
  transport=new StdioClientTransport({command:process.execPath,args:[path.resolve('src/mcp.mjs')],env:{...env,AGENTIC_BROWSER_CLIENT:'test-chatgpt',AGENTIC_BROWSER_OWNER:'mcp-integration'}});
  mcp=new Client({name:'integration-test',version:'1.0'});await mcp.connect(transport);
  const tools=await mcp.listTools();assert.equal(tools.tools.length,27);
  const reviewTool=tools.tools.find(tool=>tool.name==='browser_review_form');
  assert.equal(reviewTool.annotations.readOnlyHint,true);
  assert.equal(reviewTool.inputSchema.properties.field_refs.minItems,1);
  assert.equal(reviewTool.inputSchema.properties.field_refs.maxItems,100);
  const credentialSchema=tools.tools.find(t=>t.name==='browser_credential_fill').inputSchema;
  assert.deepEqual(credentialSchema.properties.user_approved_override.required,['item_id','origin']);
  assert.equal(credentialSchema.required.includes('user_approved_override'),false);
  const inventory=await mcp.callTool({name:'browser_inventory',arguments:{}});assert.equal(inventory.isError,undefined,JSON.stringify(inventory));
  const acquired=await client.call('acquire',{profile:'fixture',task:'Synthetic browser validation',origins:[origin]});assert.equal(acquired.browser,'running');assert.equal('token' in acquired,false);
  const heartbeat = await client.call('heartbeat', {profile:'fixture'});
  assert.ok(Date.parse(heartbeat.owner.expires_at) >= Date.parse(acquired.owner.expires_at));
  const preview = () => request({operation:'cleanup_preview'});
  assert.equal((await preview()).mode, 'dry-run');
  assert.equal((await preview()).would_close, 0);
  const viewer='http://127.0.0.1:19819/view/fixture/';
  const redirect=await fetch(viewer,{redirect:'manual'});assert.equal(redirect.status,302);assert.match(redirect.headers.get('location'),/^\/view\/fixture\/vnc.html\?autoconnect=1/);
  assert.equal(new URL(redirect.headers.get('location'),'http://127.0.0.1:19819').searchParams.get('path'),'/view/fixture/websockify');
  for(let i=0;i<12;i++){
    const page=await fetch(new URL(redirect.headers.get('location'),'http://127.0.0.1:19819'),{headers:{Connection:'close'}});
    assert.equal(page.status,200,'Viewer must not reuse websockify sockets after close');assert.match(await page.text(),/noVNC/);
  }
  await new Promise((resolve,reject)=>{
    const ws=new WebSocket('ws://127.0.0.1:19819/view/fixture/websockify','binary');
    const timer=setTimeout(()=>{ws.close();reject(Error('Viewer RFB handshake timed out'));},5000);
    ws.addEventListener('message',async event=>{try{
      const data=event.data instanceof Blob?Buffer.from(await event.data.arrayBuffer()):Buffer.from(event.data);
      assert.match(data.toString(),/^RFB /);
      assert.match((await preview()).profiles[0].reason,/viewer is connected/);
      ws.addEventListener('close',()=>{clearTimeout(timer);resolve();},{once:true});
      ws.close();
    }catch(e){clearTimeout(timer);ws.close();reject(e);}},{once:true});
    ws.addEventListener('error',()=>{clearTimeout(timer);reject(Error('Viewer WebSocket failed'));},{once:true});
  });
  assert.match((await preview()).profiles[0].reason,/lease is current/);
  const conflict=await mcp.callTool({name:'browser_acquire',arguments:{profile:'fixture',owner:'mcp-other-task',task:'Another task',origins:[origin]}});assert.equal(conflict.isError,true);assert.match(conflict.content[0].text,/BUSY/);
  const tabs=await client.call('tabs',{profile:'fixture'});assert.equal(tabs.tabs.length,1);const tab=tabs.tabs[0].tab_id;
  await client.call('navigate',{profile:'fixture',tab_id:tab,url:origin+'/shadow-fixture'});
  let shadow=await client.call('snapshot',{profile:'fixture',tab_id:tab});
  assert.ok(shadow.frames[0].controls.some(c=>c.label==='Shadow email'));
  assert.equal(shadow.frames[0].controls.find(c=>c.label==='Recurring scope').checked,true);
  await client.call('click',{profile:'fixture',tab_id:tab,ref:shadow.frames[0].controls.find(c=>c.label==='Recurring scope').ref});
  shadow=await client.call('snapshot',{profile:'fixture',tab_id:tab});assert.equal(shadow.frames[0].controls.find(c=>c.label==='Recurring scope').checked,false);
  for(const secret of ['SHADOW-INPUT-SECRET','SHADOW-PASSWORD-SECRET','SHADOW-EDITABLE-SECRET','SHADOW-HIDDEN-SECRET'])assert.equal(JSON.stringify(shadow).includes(secret),false);
  await client.call('click',{profile:'fixture',tab_id:tab,ref:shadow.frames[0].controls.find(c=>c.label==='Shadow action').ref});
  shadow=await client.call('snapshot',{profile:'fixture',tab_id:tab});assert.match(shadow.frames[0].text,/Shadow clicked/);
  await client.call('navigate',{profile:'fixture',tab_id:tab,url:origin});let snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});
  for(let i=0;snap.frames.length<2&&i<20;i++){await new Promise(r=>setTimeout(r,100));snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});}
  assert.match(snap.frames[0].text,/Fixture ready/);for(const secret of ['FAKE-PASSWORD','HIDDEN-SECRET','EDITABLE-SECRET'])assert.equal(JSON.stringify(snap).includes(secret),false);
  assert.deepEqual(snap.frames[0].embedded_origins,[origin]);
  let controls=snap.frames.flatMap(f=>f.controls);const password=controls.find(c=>c.type==='password'),button=controls.find(c=>c.label==='Show result');
  assert.equal(snap.frames.length,2);assert.equal(new Set(controls.map(c=>c.ref)).size,controls.length);
  // Even an explicit matching override cannot authorize HTTP credential entry.
  // This rejection happens before any real vault request.
  const fakeItem='00000000-0000-4000-8000-000000000000';
  await assert.rejects(client.call('credential_fill',{profile:'fixture',tab_id:tab,password_ref:password.ref,item_id:fakeItem,user_approved_override:{item_id:fakeItem,origin}}),{code:'CREDENTIAL_ORIGIN'});
  const username=controls.find(c=>c.label==='Search');
  await assert.rejects(client.call('review_form',{profile:'fixture',tab_id:tab,field_refs:[username.ref]}),{code:'REVIEW_ROUTE'});
  await assert.rejects(client.call('fixture_local_operation',{profile:'fixture',tab_id:tab}),{code:'UNKNOWN_OPERATION'});
  await client.call('click',{profile:'fixture',tab_id:tab,ref:button.ref});snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});assert.match(snap.frames[0].text,/Clicked successfully/);
  const option=snap.frames[0].controls.find(c=>c.label==='Choose fixture option');assert.equal(option.role,'option');await client.call('click',{profile:'fixture',tab_id:tab,ref:option.ref});
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});assert.match(snap.frames[0].text,/Option chosen/);
  const menu=snap.frames[0].controls.find(c=>c.label==='Open fixture menu action');assert.equal(menu.role,'menuitem');await client.call('click',{profile:'fixture',tab_id:tab,ref:menu.ref});
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});assert.match(snap.frames[0].text,/Menu chosen/);
  const cardRef = await checkDirectSignIn((op, args) => client.call(op, args), tab);
  await assert.rejects(client.call('fill', { profile: 'fixture', tab_id: tab, ref: cardRef, text: 'fixture' }), { code: 'SECRET_FIELD' });
  await assert.rejects(client.call('fill', { profile: 'fixture', tab_id: 'other-tab', ref: cardRef, text: 'fixture' }), { code: 'TAB_REQUIRED' });
  await client.call('navigate',{profile:'fixture',tab_id:tab,url:origin+'/point-fixture'});
  const image=await client.call('screenshot',{profile:'fixture',tab_id:tab});assert.equal(Buffer.from(image.base64,'base64').subarray(1,4).toString(),'PNG');
  await client.call('click_at',{profile:'fixture',tab_id:tab,capture_id:image.capture_id,x:image.viewport.width-40,y:image.viewport.height-40});
  await assert.rejects(client.call('click_at',{profile:'fixture',tab_id:tab,capture_id:image.capture_id,x:1,y:1}),{code:'STALE_CAPTURE'});
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});assert.match(snap.frames[0].text,/Point chosen/);
  const download=snap.frames.flatMap(f=>f.controls).find(c=>c.label==='Download fixture PDF');await client.call('click',{profile:'fixture',tab_id:tab,ref:download.ref});
  let files;for(let i=0;i<50;i++){files=await client.call('downloads',{profile:'fixture'});if(files.downloads[0]?.state==='ready')break;await new Promise(r=>setTimeout(r,100));}
  assert.equal(files.downloads[0].state,'ready');assert.equal(path.basename(files.downloads[0].filename),files.downloads[0].filename);assert.ok(files.downloads[0].filename.endsWith('fixture.pdf'));assert.ok(files.downloads[0].local_path.startsWith(path.join(root,'profiles/fixture/downloads')));
  const artifact=await client.call('artifact',{profile:'fixture',download_id:files.downloads[0].id});assert.equal(Buffer.from(artifact.base64,'base64').toString().startsWith('%PDF'),true);
  // Upload through a real browser file input; wrong checksums attach nothing.
  // Fixture adds the input through its own server response, never a personal page.
  await client.call('navigate',{profile:'fixture',tab_id:tab,url:origin+'/upload-fixture'});
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});
  const input=snap.frames[0].controls.find(c=>c.type==='file');
  const uploadPath=path.join(root,'attachment.txt');fs.writeFileSync(uploadPath,'synthetic upload');
  const { createHash }=await import('node:crypto');const checksum=createHash('sha256').update('synthetic upload').digest('hex');
  await assert.rejects(client.call('upload',{profile:'fixture',tab_id:tab,ref:input.ref,file_path:uploadPath,expected_sha256:'0'.repeat(64)}),{code:'UPLOAD_HASH_MISMATCH'});
  const uploaded=await client.call('upload',{profile:'fixture',tab_id:tab,ref:input.ref,file_path:uploadPath,expected_sha256:checksum});
  assert.equal(uploaded.attached,true);assert.equal(uploaded.bytes,16);
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});assert.match(snap.frames[0].text,/Attached: attachment.txt/);
  // Custom upload widgets expose a button and a hidden native file input.
  await client.call('navigate',{profile:'fixture',tab_id:tab,url:origin+'/picker-fixture'});
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});
  assert.equal(snap.frames[0].controls.some(c=>c.type==='file'),false);
  const picker=snap.frames[0].controls.find(c=>c.label==='Browse PDF');
  await assert.rejects(client.call('upload',{profile:'fixture',tab_id:tab,ref:picker.ref,file_path:uploadPath,expected_sha256:'0'.repeat(64)}),{code:'UPLOAD_HASH_MISMATCH'});
  const picked=await client.call('upload',{profile:'fixture',tab_id:tab,ref:picker.ref,file_path:uploadPath,expected_sha256:checksum});
  assert.equal(picked.attached,true);
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});assert.match(snap.frames[0].text,/Attached: attachment.txt/);
  // Native buttons outside forms default to type=submit, as in Google's
  // document picker. They still open the site's real file chooser.
  await client.call('navigate',{profile:'fixture',tab_id:tab,url:origin+'/default-picker-fixture'});
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});
  const defaultPicker=snap.frames[0].controls.find(c=>c.label==='Browse document');
  assert.equal(defaultPicker.type,null);
  await assert.rejects(client.call('upload',{profile:'fixture',tab_id:tab,ref:defaultPicker.ref,file_path:uploadPath,expected_sha256:'0'.repeat(64)}),{code:'UPLOAD_HASH_MISMATCH'});
  const defaultPicked=await client.call('upload',{profile:'fixture',tab_id:tab,ref:defaultPicker.ref,file_path:uploadPath,expected_sha256:checksum});
  assert.equal(defaultPicked.attached,true);
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});assert.match(snap.frames[0].text,/Attached: attachment.txt/);
  // Do not broaden uploads to a submit button associated with a form.
  await client.call('navigate',{profile:'fixture',tab_id:tab,url:origin+'/submit-fixture'});
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});
  const submit=snap.frames[0].controls.find(c=>c.label==='Submit form');
  await assert.rejects(client.call('upload',{profile:'fixture',tab_id:tab,ref:submit.ref,file_path:uploadPath,expected_sha256:checksum}),{code:'UPLOAD_FIELD'});
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});assert.match(snap.frames[0].text,/Not submitted/);
  // Native keyboard events update a rich editor's model; multiline fill must
  // replace its old draft without pressing the site's submit shortcut.
  await client.call('navigate',{profile:'fixture',tab_id:tab,url:origin+'/editor-fixture'});
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});
  const editor=snap.frames[0].controls.find(c=>c.label==='Draft');
  const draft='Léa’s synthetic draft\r\nSecond line\rThird line '+ 'Long abstract text. '.repeat(100).trimEnd();
  await client.call('fill',{profile:'fixture',tab_id:tab,ref:editor.ref,text:draft});
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});
  assert.match(snap.frames[0].text,/Pending/);assert.equal(snap.frames[0].text.includes('synthetic draft'),false);
  await client.call('click',{profile:'fixture',tab_id:tab,ref:snap.frames[0].controls.find(c=>c.label==='Send draft').ref});
  snap=await client.call('snapshot',{profile:'fixture',tab_id:tab});
  assert.ok(snap.frames[0].text.includes(JSON.stringify({model:draft.replace(/\r\n?/g,'\n'),submissions:1})));
  await assert.rejects(client.call('navigate',{profile:'fixture',tab_id:tab,url:'file:///etc/passwd'}),{code:'URL_BLOCKED'});
  await assert.rejects(client.call('navigate',{profile:'fixture',tab_id:tab,url:origin+'/redirect'}),{code:'NAVIGATION_FAILED'});
  await client.call('handoff',{profile:'fixture'});assert.equal((await client.call('acquire',{profile:'fixture',task:'Synthetic validation'})).state,'user_handoff');
  assert.match((await preview()).profiles[0].reason,/handoff is pinned/);
  await assert.rejects(client.call('click',{profile:'fixture',tab_id:tab,ref:button.ref}),{code:'HANDOFF_ACTIVE'});await client.call('resume',{profile:'fixture'});
  await client.call('release',{profile:'fixture'});assert.equal((await request({operation:'inventory'})).profiles[0].browser,'stopped');
  assert.match(await (await fetch('http://127.0.0.1:19819/')).text(), /<details><summary>Stopped profiles \(1\)<\/summary>/);
  await client.call('acquire',{profile:'fixture',task:'Persistent profile check',origins:[origin]});assert.equal((await client.call('downloads',{profile:'fixture'})).downloads.length,1);await client.call('release',{profile:'fixture'});
  const owned={profile:'fixture',owner:'stable-remote-task'};
  assert.equal((await mcp.callTool({name:'browser_acquire',arguments:{...owned,task:'MCP reconnect check',origins:[origin]}})).isError,undefined);
  const mcpTabs=JSON.parse((await mcp.callTool({name:'browser_tabs',arguments:owned})).content[0].text);
  const mcpTab=mcpTabs.tabs[0].tab_id;
  await checkDirectSignIn(async (op, args) => {
    const response = await mcp.callTool({ name: 'browser_' + op, arguments: { ...owned, ...args } });
    assert.equal(response.isError, undefined, response.content[0]?.text);
    return JSON.parse(response.content[0].text);
  }, mcpTab);
  assert.equal((await mcp.callTool({name:'browser_navigate',arguments:{...owned,tab_id:mcpTab,url:origin+'/point-fixture'}})).isError,undefined);
  const mcpImage=await mcp.callTool({name:'browser_screenshot',arguments:{...owned,tab_id:mcpTab}});
  assert.equal(mcpImage.isError,undefined);assert.equal(mcpImage.content[1].type,'image');
  const mcpCapture=JSON.parse(mcpImage.content[0].text);
  const mcpPoint={...owned,tab_id:mcpTab,capture_id:mcpCapture.capture_id,x:mcpCapture.viewport.width-40,y:mcpCapture.viewport.height-40};
  assert.equal((await mcp.callTool({name:'browser_click_at',arguments:mcpPoint})).isError,undefined);
  assert.match((await mcp.callTool({name:'browser_snapshot',arguments:{...owned,tab_id:mcpTab}})).content[0].text,/Point chosen/);
  const replay=await mcp.callTool({name:'browser_click_at',arguments:mcpPoint});assert.equal(replay.isError,true);assert.match(replay.content[0].text,/STALE_CAPTURE/);
  await mcp.callTool({name:'browser_handoff',arguments:owned});await mcp.close();await transport.close();
  transport=new StdioClientTransport({command:process.execPath,args:[path.resolve('src/mcp.mjs')],env:{...env,AGENTIC_BROWSER_CLIENT:'test-chatgpt'}});
  mcp=new Client({name:'reconnected-test',version:'1.0'});await mcp.connect(transport);
  const resumed=await mcp.callTool({name:'browser_acquire',arguments:{...owned,task:'MCP reconnect check',origins:[origin]}});
  assert.equal(JSON.parse(resumed.content[0].text).state,'user_handoff');
  await mcp.callTool({name:'browser_release',arguments:{...owned,end_handoff:true}});
  console.log('PASS: viewer redirect, repeated asset requests and RFB WebSocket handshake; real rendered navigation/click, embedded origin diagnostics, masked screenshot/capture-bound picker via RPC and MCP, no input/hidden/editable leakage, direct password and code entry, card-field rejection, ownership conflict, download/hash/artifact, blocked file URL, MFA preservation, profile/download persistence, MCP discovery/inventory.');
}catch(e){console.error('Integration failed:',String(e.stack).split('\n').slice(0,5).join('\n'));if(log)console.error(log);process.exitCode=1;}
finally{await mcp?.close().catch(()=>{});await transport?.close().catch(()=>{});daemon.kill('SIGTERM');await new Promise(r=>{if(daemon.exitCode!==null)return r();daemon.once('exit',r);setTimeout(r,10000);});fixture.closeAllConnections();await new Promise(r=>fixture.close(r));fs.rmSync(root,{recursive:true,force:true});}
