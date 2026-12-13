import test from 'node:test';
import assert from 'node:assert/strict';
import { fillSavedCard, redactCardSecrets } from '../src/cards.mjs';
import { Runtime } from '../src/runtime.mjs';
const item_id='00000000-0000-4000-8000-000000000000',url='https://merchant.example/pay';
const input=()=>({values:[],isVisible:async()=>true,evaluate:async()=> 'INPUT',fill:async function(value){this.values.push(value);}});
function fixture(){return {item_id,expected_last_four:'4242',origin:'https://merchant.example',url,currentUrl:()=>url,fields:{number:input(),month:input(),year:input(),cvv:input()},resolveItem:async()=>({number:'4242424242424242',code:'123',expMonth:'6',expYear:'2035'})};}
test('synthetic card travels internally, never returns its number/code or submits',async()=>{
  const f=fixture(),result=await fillSavedCard(f);
  assert.deepEqual(f.fields.number.values,['4242424242424242']);assert.deepEqual(f.fields.cvv.values,['123']);
  assert.equal(result.last_four,'4242');assert.equal(result.submitted,false);assert.equal(JSON.stringify(result).includes('4242424242424242'),false);
});
test('wrong last four, missing fields, hidden fields and non-HTTPS refuse card entry',async()=>{
  for(const modify of [f=>({...f,expected_last_four:'9999'}),f=>({...f,fields:{}}),f=>({...f,fields:{...f.fields,cvv:{...input(),isVisible:async()=>false}}}),f=>({...f,url:'http://merchant.example/pay'})]){
    const f=fixture();await assert.rejects(fillSavedCard(modify(f)));assert.deepEqual(f.fields.number.values,[]);
  }
});
test('navigation after vault retrieval refuses all writes',async()=>{
  const f=fixture();await assert.rejects(fillSavedCard({...f,currentUrl:()=> 'https://merchant.example/other'}),{code:'CARD_ORIGIN'});assert.deepEqual(f.fields.number.values,[]);
});
test('card resolution failure is sanitized',async()=>{
  await assert.rejects(fillSavedCard({...fixture(),resolveItem:async()=>{throw Error('SYNTHETIC-SECRET');}}),e=>e.code==='VAULT_UNAVAILABLE'&&!e.message.includes('SYNTHETIC-SECRET'));
});
test('combined expiry and preview redaction preserve only approved last four',async()=>{
  const f=fixture(),remembered=[];f.fields.expiry=input();delete f.fields.month;delete f.fields.year;
  await fillSavedCard({...f,rememberSecrets:values=>remembered.push(...values)});
  assert.deepEqual(f.fields.expiry.values,['06/35']);
  assert.equal(redactCardSecrets('4242 4242 4242 4242; CVV 123; ending 4242',remembered),'[REDACTED]; CVV [REDACTED]; ending 4242');
});
test('screenshots after card fill cannot leak a merchant card preview',async()=>{
  const runtime=new Runtime();runtime.sessions.set('fixture',{cardSecrets:new Set(['4242424242424242']),pages:new Map([['tab',{}]])});
  await assert.rejects(runtime.operation('screenshot',{tab_id:'tab'},{profile:'fixture'}),{code:'SENSITIVE_SCREENSHOT'});
});
