import test from 'node:test';
import assert from 'node:assert/strict';
import { fillSavedCredentials, matchesVaultOrigin } from '../src/credentials.mjs';
const id='00000000-0000-4000-8000-000000000000';
function input(type){return {values:[],isVisible:async()=>true,getAttribute:async()=>type,fill:async function(v){this.values.push(v);}};}
test('credential matching pins exact hosts or explicit official adapters',()=>{
  assert.equal(matchesVaultOrigin('https://bank.example',['https://bank.example/login']),true);
  assert.equal(matchesVaultOrigin('https://evil.bank.example',['https://bank.example']),false);
  assert.equal(matchesVaultOrigin('https://bank.example.evil.invalid',['https://bank.example']),false);
  assert.equal(matchesVaultOrigin('https://auth.openai.com',['chatgpt.com']),true);
});
test('credentials travel in memory to inputs, are not returned, and never submit',async()=>{
  const password=input('password'),username=input('email');const result=await fillSavedCredentials({item_id:id,password,username,origin:'https://bank.example',currentOrigin:()=> 'https://bank.example',resolveItem:async()=>({password:'FAKE-SECRET',username:'fake@example.com',uris:['https://bank.example']})});
  assert.deepEqual(password.values,['FAKE-SECRET']);assert.deepEqual(username.values,['fake@example.com']);assert.equal(JSON.stringify(result).includes('FAKE-SECRET'),false);assert.equal(result.submitted,false);
});
test('wrong origin, hidden field and navigation race refuse secret fill',async()=>{
  const password=input('password');
  const args={item_id:id,password,origin:'https://bank.example',currentOrigin:()=> 'https://evil.invalid',resolveItem:async()=>({password:'FAKE-SECRET',uris:['https://bank.example']})};
  await assert.rejects(fillSavedCredentials(args),{code:'CREDENTIAL_ORIGIN'});assert.deepEqual(password.values,[]);
  await assert.rejects(fillSavedCredentials({...args,currentOrigin:()=>args.origin,resolveItem:async()=>({password:'FAKE-SECRET',uris:['https://other.example']})}),{code:'CREDENTIAL_ORIGIN'});
  await assert.rejects(fillSavedCredentials({...args,password:{...password,isVisible:async()=>false}}),{code:'CREDENTIAL_FORM'});
});

test('explicit Bitwarden base-domain matching respects public and private suffixes',()=>{
  const base = uri => [{uri, match:0}];
  assert.equal(matchesVaultOrigin('https://hq.ssrn.com',base('https://ssrn.com/')),true);
  assert.equal(matchesVaultOrigin('https://login.example.co.uk',base('https://www.example.co.uk/')),true);
  assert.equal(matchesVaultOrigin('https://other.co.uk',base('https://example.co.uk/')),false);
  assert.equal(matchesVaultOrigin('https://ssrn.com.evil.com',base('https://ssrn.com/')),false);
  assert.equal(matchesVaultOrigin('https://notssrn.com',base('https://ssrn.com/')),false);
  assert.equal(matchesVaultOrigin('https://bob.github.io',base('https://alice.github.io/')),false);
  assert.equal(matchesVaultOrigin('https://login.alice.github.io',base('https://alice.github.io/')),true);
  for(const uri of ['https://co.uk','https://github.io','https://localhost','https://site.local','https://127.0.0.1']) {
    assert.equal(matchesVaultOrigin(uri,base(uri)),false,uri);
  }
  assert.equal(matchesVaultOrigin('http://hq.ssrn.com',base('https://ssrn.com/')),false);
  assert.equal(matchesVaultOrigin('https://user:pass@hq.ssrn.com',base('https://ssrn.com/')),false);
});

test('saved host, exact and never modes are not broadened by adapters or defaults',()=>{
  assert.equal(matchesVaultOrigin('https://bank.example:8443/login',[{uri:'http://bank.example:8443',match:1}]),true);
  assert.equal(matchesVaultOrigin('https://sub.bank.example',[{uri:'https://bank.example',match:1}]),false);
  assert.equal(matchesVaultOrigin('https://bank.example',[{uri:'https://bank.example:8443',match:1}]),false);
  assert.equal(matchesVaultOrigin('https://bank.example/login',[{uri:'https://bank.example/login',match:3}]),true);
  assert.equal(matchesVaultOrigin('https://bank.example/other',[{uri:'https://bank.example/login',match:3}]),false);
  assert.equal(matchesVaultOrigin('https://bank.example/login?q=x',[{uri:'https://bank.example/login',match:3}]),false);
  assert.equal(matchesVaultOrigin('https://auth.openai.com',[{uri:'https://chatgpt.com',match:3}]),false);
  for(const match of [2,4,5,99,'0']) {
    assert.equal(matchesVaultOrigin('https://bank.example',[{uri:'https://bank.example',match}]),false);
  }
  assert.equal(matchesVaultOrigin('https://sub.bank.example',[{uri:'https://bank.example',match:null}]),false);
  assert.equal(matchesVaultOrigin('https://bank.example',[{uri:'https://bank.example',match:null}]),true);
  assert.equal(matchesVaultOrigin('https://bank.example',[null,{},42]),false);
});

test('general user-approved override fills a mismatched credential only for that call',async()=>{
  const origin='https://login.other.com',password=input('password'),username=input('email');
  const args={item_id:id,password,username,origin,currentOrigin:()=>origin,
    resolveItem:async()=>({username:'fake@example.com',password:'FAKE-SECRET',uris:[{uri:'https://account.example.com',match:5}]})};
  await assert.rejects(fillSavedCredentials(args),{code:'CREDENTIAL_ORIGIN'});
  const result=await fillSavedCredentials({...args,user_approved_override:{item_id:id,origin}});
  assert.deepEqual(password.values,['FAKE-SECRET']);
  assert.deepEqual(username.values,['fake@example.com']);
  assert.equal(result.override_used,true);assert.equal(result.submitted,false);
  assert.equal(JSON.stringify(result).includes('FAKE-SECRET'),false);
  await assert.rejects(fillSavedCredentials(args),{code:'CREDENTIAL_ORIGIN'});
  assert.equal(password.values.length,1,'Override must not persist');
});

test('override cannot bypass destination, item, HTTPS, form or navigation checks',async()=>{
  const origin='https://login.other.com',password=input('password');
  const args={item_id:id,password,origin,currentOrigin:()=>origin,
    resolveItem:async()=>({password:'FAKE-SECRET',uris:[]})};
  for(const override of [true,null,{}, {item_id:id,origin:'https://wrong.com'},
    {item_id:'11111111-1111-4111-8111-111111111111',origin}, {item_id:id,origin:origin+'/path'}]) {
    await assert.rejects(fillSavedCredentials({...args,user_approved_override:override}),{code:'CREDENTIAL_OVERRIDE'});
  }
  const user_approved_override={item_id:id,origin};
  await assert.rejects(fillSavedCredentials({...args,user_approved_override,currentOrigin:()=> 'https://wrong.com'}),{code:'CREDENTIAL_ORIGIN'});
  await assert.rejects(fillSavedCredentials({...args,user_approved_override,password:{...password,isVisible:async()=>false}}),{code:'CREDENTIAL_FORM'});
  await assert.rejects(fillSavedCredentials({...args,user_approved_override,resolveItem:async()=>({uris:[]})}),{code:'CREDENTIAL_FORM'});
  await assert.rejects(fillSavedCredentials({...args,origin:'http://login.other.com',user_approved_override:{item_id:id,origin:'http://login.other.com'}}),{code:'CREDENTIAL_ORIGIN'});
  assert.deepEqual(password.values,[]);
});

test('saved base matching reaches inputs and full-URL matching detects same-origin navigation',async()=>{
  const origin='https://hq.ssrn.com',url=origin+'/login',password=input('password');
  const args={item_id:id,password,origin,url,currentOrigin:()=>origin,currentUrl:()=>url,
    resolveItem:async()=>({password:'FAKE-SECRET',uris:[{uri:'https://ssrn.com',match:0}]})};
  const result=await fillSavedCredentials(args);
  assert.equal(result.override_used,false);assert.equal(password.values.length,1);
  await assert.rejects(fillSavedCredentials({...args,currentUrl:()=>origin+'/different'}),{code:'CREDENTIAL_ORIGIN'});
  assert.equal(password.values.length,1);
});

test('HTML input type casing preserves password and text/email semantics', async () => {
  for (const [usernameType, passwordType] of [['TEXT', 'PASSWORD'], ['Email', 'Password'], [null, 'PASSWORD']]) {
    const username = input(usernameType);
    const password = input(passwordType);
    const origin = 'https://applicant.example';
    const result = await fillSavedCredentials({ item_id: id, username, password, origin,
      currentOrigin: () => origin,
      resolveItem: async () => ({ username: 'fake@example.com', password: 'FAKE-SECRET', uris: [origin] }),
    });
    assert.deepEqual(username.values, ['fake@example.com']);
    assert.deepEqual(password.values, ['FAKE-SECRET']);
    assert.equal(result.submitted, false);
  }
});

test('case normalization does not permit other input types or read credentials early', async () => {
  for (const [usernameType, passwordType] of [['HIDDEN', 'PASSWORD'], ['PASSWORD', 'PASSWORD'], ['TEXT', 'TEXT'], ['TEXT', 'PASSWORD ']]) {
    const username = input(usernameType);
    const password = input(passwordType);
    const origin = 'https://applicant.example';
    await assert.rejects(fillSavedCredentials({ item_id: id, username, password, origin,
      currentOrigin: () => origin,
      resolveItem: async () => { assert.fail('Invalid input type reached credential resolver'); },
    }), { code: 'CREDENTIAL_FORM' });
    assert.deepEqual(username.values, []);
    assert.deepEqual(password.values, []);
  }
});
