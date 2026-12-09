import test from 'node:test';
import assert from 'node:assert/strict';
import {dispatchTelegramCreditRecovery} from '../src/modules/commerce/recovery.js';

test('recovery sends only the purchase reference and continues after an unavailable delivery', async () => {
  const endpoint='http://127.0.0.1/webhook/telegram-credit-recovery';
  const requests:string[]=[];
  const transport: typeof fetch=async (url,init)=>{
    assert.equal(url,endpoint);
    assert.equal(init?.method,'POST');
    assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init.headers).get('x-test-credential'),'test-scope');
    const body=JSON.parse(String(init.body));
    assert.deepEqual(Object.keys(body),['purchase_id']);
    requests.push(body.purchase_id);
    return new Response(null,{status:body.purchase_id==='blocked'?503:202});
  };
  const ids=['blocked','a','b','c','d','e'];
  await assert.rejects(dispatchTelegramCreditRecovery(ids.map(purchase_id=>({purchase_id})),endpoint,
    'x-test-credential','test-scope',transport),/telegram_credit_recovery_unavailable/);
  assert.deepEqual(requests,ids);
});
