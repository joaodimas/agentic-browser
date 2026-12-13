import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {runTunnel} from '../src/tunnel.mjs';

test('encrypted tunnel key travels only in child memory; unrelated account overrides are removed',async()=>{
  const synthetic='sk-'+'SYNTHETIC'.repeat(8),buffer=Buffer.from(synthetic);let launched;
  const code=await runTunnel(['doctor','--profile','agentic-browser'],{
    home:'/fixture',env:{PATH:'/bin',AGENTIC_BROWSER_CONFIG_DIR:'/fixture/config',OPENAI_API_KEY:'unrelated',OPENAI_ADMIN_KEY:'admin',CODEX_HOME:'/alternate',CODEX_THREAD_ID:'another-task',CLAUDE_SESSION_ID:'another-session',AGENTIC_BROWSER_OWNER:'other',CONTROL_PLANE_API_KEY:'old',CONTROL_PLANE_BASE_URL:'https://wrong.invalid',MCP_COMMAND:'wrong-command',LOG_HTTP_RAW_UNSAFE:'true'},
    decrypt:(command,args)=>{assert.equal(command,'systemd-creds');assert.deepEqual(args,['decrypt','--user','--name=agentic-browser-tunnel','/fixture/config/tunnel-runtime.cred','-']);return {status:0,stdout:buffer};},
    launch:(command,args,options)=>{launched={command,args,env:{...options.env}};const child=new EventEmitter();queueMicrotask(()=>child.emit('exit',0));return child;},
  });
  assert.equal(code,0);assert.equal(launched.env.CONTROL_PLANE_API_KEY,synthetic);assert.equal(launched.env.LOG_HTTP_RAW_UNSAFE,'false');
  for(const key of ['OPENAI_API_KEY','OPENAI_ADMIN_KEY','CONTROL_PLANE_BASE_URL','MCP_COMMAND','CODEX_THREAD_ID','CLAUDE_SESSION_ID','AGENTIC_BROWSER_OWNER'])assert.equal(key in launched.env,false);
  assert.equal(launched.env.CODEX_HOME,'/fixture/.codex');
  assert.equal(JSON.stringify(launched.args).includes(synthetic),false);assert.ok(buffer.every(b=>b===0));
});
test('failed decryption does not launch a client',async()=>{
  await assert.rejects(runTunnel(['run'],{decrypt:()=>({status:1,stdout:Buffer.alloc(0)}),launch:()=>assert.fail('Must not launch')}),/credential unavailable/);
});
test('unsafe raw logging, literal keys and admin-key arguments are refused before decryption',async()=>{
  for(const args of [['--log.http-raw-unsafe'],['--admin-key','env:ADMIN'],['sk-'+'x'.repeat(40)]])await assert.rejects(runTunnel(args,{decrypt:()=>assert.fail('Must not decrypt')}),/Unsafe/);
});


test('migration can reuse an existing ciphertext path and credential name', async () => {
  const synthetic = 'sk-' + 'MIGRATIONFIXTURE'.repeat(4), buffer = Buffer.from(synthetic);
  let launched;
  const code = await runTunnel(['doctor'], {
    home: '/fixture/home',
    env: { PATH: '/bin', AGENTIC_BROWSER_TUNNEL_CREDENTIAL_FILE: '/fixture/existing config/runtime.cred',
      AGENTIC_BROWSER_TUNNEL_CREDENTIAL_NAME: 'existing-fixture-tunnel' },
    decrypt: (command, args) => {
      assert.equal(command, 'systemd-creds');
      assert.deepEqual(args, ['decrypt', '--user', '--name=existing-fixture-tunnel',
        '/fixture/existing config/runtime.cred', '-']);
      return { status: 0, stdout: buffer };
    },
    launch: (command, args, options) => {
      launched = { args, env: { ...options.env } };
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    },
  });
  assert.equal(code, 0);
  assert.equal(launched.env.CONTROL_PLANE_API_KEY, synthetic);
  assert.equal(JSON.stringify(launched.args).includes(synthetic), false);
  assert.ok(buffer.every(byte => byte === 0));
});
