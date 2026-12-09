import {setMediaPlanFixture,setMediaDiscountFixture} from './support/commerceConfig.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHmac} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import postgres from 'postgres';
import {assertWebContract} from './support/webContract.js';
import {installTestEnv,testTelegramUxCopy} from './testEnv.js';

test('Web video and Full use the real local PostgreSQL Commerce ledger',async(t)=>{
 const url=process.env.TEST_DATABASE_URL;if(!url)throw new Error('TEST_DATABASE_URL required');
 const parsed=new URL(url);assert.ok(['localhost','127.0.0.1'].includes(parsed.hostname)&&parsed.pathname.includes('test'),'Isolated local test DB required');
 process.env.NODE_ENV='test';process.env.DATABASE_URL=url;installTestEnv();
 const invoice={title:'Neutral test',description:'Neutral synthetic product',label:'Test',button_text:'Buy',amount_xtr:10,amount_rub:100};
 setMediaPlanFixture('subscriptions',[{...invoice,sku:'test_base_video',days:30,amount_rub:300,amount_xtr:30,amount_crd:750},{...invoice,sku:'test_base_14',days:14,amount_crd:500},{...invoice,sku:'test_full_video',tier:'full',days:30,amount_rub:1000,amount_xtr:100,amount_crd:1500}]);
 setMediaPlanFixture('photos',[{...invoice,sku:'test_photo_video',amount_crd:40}]);
 setMediaPlanFixture('actions',[{...invoice,sku:'test_fast_skip',amount_crd:120,feature_key:'fast_scene_skip'},{...invoice,sku:'test_video_unlock',amount_crd:160,feature_key:'video_unlock'},{...invoice,sku:'test_scene_unlock',amount_crd:200,feature_key:'scene_unlock'},
  {...invoice,sku:'test_video_pass',amount_crd:400,feature_key:'video_pass',amount_rub:500,scene_unlock_upgrade:{amount_xtr:91,amount_rub:333,amount_crd:250,discount_percent:50}}]);
 process.env.MEDIA_VIDEO_ENABLED='true';setMediaDiscountFixture('upgrade_percent',10);setMediaDiscountFixture('full_percent',15);process.env.SUPABASE_URL='https://example.supabase.co';process.env.SUPABASE_SERVICE_ROLE_KEY='synthetic';
 const [{WebRepository},{WebCommerceRepository},{WebCommerceService},{WebVideoAccess},{VideoCommerceRepository},{MediaCommerceDecisionService},{MediaCommerceRepository},{PaymentProviderRegistry}]=await Promise.all([import('../src/modules/chats/webRepository.js'),import('../src/modules/commerce/webPurchaseRepository.js'),import('../src/web/commerce.js'),import('../src/modules/media/webVideoAccess.js'),import('../src/modules/media/videoRepository.js'),import('../src/application/mediaCommerceDecision.js'),import('../src/application/mediaCommerceRepository.js'),import('../src/payments/providers.js')]);
 let measuredQueries:string[]|null=null;
 const db=postgres(url,{max:8,prepare:false,onnotice:()=>{},debug:(_connection,statement)=>{measuredQueries?.push(statement);}});t.after(()=>db.end());
 const accounts=new WebRepository(db);let signed=0;
 const access=new WebVideoAccess(db,async()=>{signed++;return 'https://example.invalid/synthetic-signed-video';});
 const repo=new WebCommerceRepository(db,access);
 const decisions=new MediaCommerceDecisionService(new MediaCommerceRepository(db),{async createStarsInvoice(){throw new Error('Forbidden external call');}},null,new VideoCommerceRepository(db),undefined,{async getTelegramCopy(){return testTelegramUxCopy;}});
 const provider={id:'test_video',platforms:['web' as const],async create(input:any){return {external_id:'external-'+input.order_id,external_kind:'payment' as const,checkout_url:'https://example.invalid/pay',expires_at:null};},verifyNotification(raw:string){return JSON.parse(raw);}};
 const service=new WebCommerceService(repo,new PaymentProviderRegistry([provider]),decisions,accounts);
 const proofs=new Map<string,NonNullable<Parameters<typeof service.purchase>[2]>>();
 const checkout=(userId:string,input:Parameters<typeof service.purchase>[1],proof=proofs.get(userId))=>service.purchase(userId,input,proof);
 const owner=async(confirmed=false)=>{
  const identity={auth_user_id:randomUUID(),is_anonymous:false,display_name:'Video fixture',locale:'en',...(confirmed?{auth_methods:['email' as const]}:{})};
  const userId=(await accounts.bootstrap(identity)).user_id;
  proofs.set(userId,{...identity,auth_methods:['email']});
  await accounts.updateMe(userId,{language:'en'});
  await accounts.confirmAge(userId);await accounts.acceptTerms(userId);
  const created=await accounts.createChat(userId,1,'roleplay',randomUUID());
  const [c]=await db`SELECT chat_id FROM public.chat_state WHERE chat_code=${created.chat.chat_code}`;const chatId=Number(c!.chat_id),scene='video-web-'+randomUUID();
  await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${chatId},${scene},'roleplay',1)`;
  await db`UPDATE public.chat_state SET active_scene_session_id=${scene},current_turn_no=0,scene_turn_no=0 WHERE chat_id=${chatId}`;
  await db`UPDATE app_private.web_operations SET status='completed' WHERE chat_id=${chatId}`;
  return {userId,chatId,scene,code:created.chat.chat_code,identity};
 };
 const media=async(o:Awaited<ReturnType<typeof owner>>,open=true)=>{
  const id=randomUUID(),vid=randomUUID(),loc='fixture'+id.replaceAll('-',''),signature=loc+'_close_sitting_dress_front';
  await db`UPDATE public.chat_scene_sessions SET entry_scene_start_hint_json=${db.json({location:loc,pose:'sitting',clothes:'dress',partner_position:'front'})} WHERE chat_id=${o.chatId} AND scene_session_id=${o.scene}`;
  await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status) VALUES(1,${id},${signature},'fixture',${id+'.png'},'ready')`;
  await db`INSERT INTO public.video_catalog(video_id,character_i,media_signature,source_photo_uuid,storage_path,status) VALUES(${vid},1,${signature},${id},${vid+'.mp4'},'ready')`;
  await service.prepareOffer(o.userId,o.code,{media_id:id,sku:'test_photo_video',media_signature:signature});
  const offer=await repo.getOffer(o.userId,o.code,id);assert.ok(offer);
  if(open){const opened=await service.unlock(o.userId,o.code,id,{client_message_id:randomUUID()});assert.equal('unlocked' in opened&&opened.unlocked,true);}
  return {id,vid,signature,panel:offer.panel_id};
 };
 if(process.env.MP_PHOTO_BROWSER_EVIDENCE)return t.test('Chromium records photo delivery timings through real HTTP and PostgreSQL',async()=>{
  const {webCredits,MEDIA_PHOTO_PLANS_JSON}=(await import('../src/config.js')).config;
  const priceCrd=MEDIA_PHOTO_PLANS_JSON.find(plan=>plan.sku==='test_photo_video')?.amount_crd;
  assert.ok(priceCrd);
  const old={enabled:webCredits.enabled,registrationReward:webCredits.registrationReward};
  Object.assign(webCredits,{enabled:true,registrationReward:process.env.MP_PHOTO_CREDITS_ONLY==='1'?2500:500});
  try{
   const o=await owner(true);
   const integration=await import(new URL('./support/webVideoBrowser.mjs',import.meta.url).href);
   const timings=await import(new URL('./support/webPhotoTimings.mjs',import.meta.url).href);
   await integration.run({db,accounts,decisions,providers:service.providers,o,
    photoScenario:(fixture:unknown)=>timings.run(fixture,()=>media(o,false),priceCrd)});
  }finally{Object.assign(webCredits,old);}
 });
 await t.test('direct photo delivery uses the bound offer, preserves one gift and avoids pricing the whole chat',async(t)=>{
  const {webCredits}=(await import('../src/config.js')).config;
  const previous=webCredits.enabled;
  webCredits.enabled=true;
  t.after(()=>{webCredits.enabled=previous;measuredQueries=null;});
  const o=await owner(true),m=await media(o,false);
  await db`UPDATE public.users SET entitlements_jsonb='{"free_photo_unlocks":1}' WHERE user_id=${o.userId}`;
  const plans=t.mock.method(decisions,'webProductPlans');
  const open=()=>service.unlock(o.userId,o.code,m.id,{client_message_id:randomUUID()});
  const samples=[];
  for (const operation of ['new_gift','reopen']) {
   measuredQueries=[];
   const start=performance.now(),receipt=await open();
   const elapsedMs=performance.now()-start;
   const queries:string[]=measuredQueries;
   measuredQueries=null;
   assert.ok('unlocked' in receipt && receipt.unlocked && receipt.photo_url?.endsWith(m.id+'.png'));
   samples.push({operation,elapsedMs,queries:queries.length,fullPlans:plans.mock.callCount(),
    catalogByUuid:queries.filter(q=>/FROM public\.media_catalog mc\s+WHERE LOWER\(mc\.uuid/i.test(q)).length,
    scene:('scene_session_id' in receipt && receipt.scene_session_id===o.scene),panel:('panel_id' in receipt && receipt.panel_id===String(m.panel))});
   plans.mock.resetCalls();
  }
  if(process.env.MP_PHOTO_SQL_EVIDENCE)await writeFile(process.env.MP_PHOTO_SQL_EVIDENCE,JSON.stringify(samples,null,2));
  const [state]=await db`SELECT entitlements_jsonb->>'free_photo_unlocks' AS gifts,
   (SELECT count(*)::int FROM app_private.credit_ledger WHERE user_id=${o.userId} AND reason='spend') AS debits
   FROM public.users WHERE user_id=${o.userId}`;
  assert.equal(state!.gifts,'0');assert.equal(state!.debits,0);
  const foreign=await owner();
  await assert.rejects(service.unlock(foreign.userId,o.code,m.id,{client_message_id:randomUUID()}),{statusCode:404});
  await db`UPDATE public.chat_state SET active_scene_session_id=NULL WHERE chat_id=${o.chatId}`;
  await assert.rejects(open(),{statusCode:404});
  assert.deepEqual(samples.map(s=>[s.fullPlans,s.catalogByUuid,s.scene,s.panel]),[[0,0,true,true],[0,1,true,true]]);
 });

 await t.test('an included Web photo uses the purchased subscription or scene without another credit debit',async()=>{
  const {webCredits}=(await import('../src/config.js')).config;
  const old={enabled:webCredits.enabled,registrationReward:webCredits.registrationReward};
  Object.assign(webCredits,{enabled:true,registrationReward:1000});
  try{
   for(const [sku,price,reason] of [['test_base_video',750,'subscription'],['test_scene_unlock',200,'scene_pass']] as const){
    const o=await owner(true),m=await media(o,false);
    const purchase=await checkout(o.userId,{sku,client_message_id:randomUUID(),settlement:'credits',
     expected_price:{amount:String(price),currency:'CRD'},...(reason==='scene_pass'?{chat_code:o.code,expected_scene_session_id:o.scene}:{})},o.identity);
    assert.ok('purchase_id' in purchase && purchase.status==='fulfilled');
    for(let attempt=0;attempt<2;attempt++){
     const access=await service.unlock(o.userId,o.code,m.id,{client_message_id:randomUUID()});
     assert.ok('unlocked' in access && access.unlocked);
     assert.equal(access.scene_session_id,o.scene);assert.equal(access.panel_id,String(m.panel));
     assert.ok(access.photo_url.endsWith(m.id+'.png'));
    }
    const [entry]=await db`SELECT count(*)::int AS debits,sum(amount)::int AS total FROM app_private.credit_ledger WHERE user_id=${o.userId} AND reason='spend'`;
    assert.deepEqual([entry!.debits,entry!.total],[1,-price]);
    const photos=await db`SELECT event_type FROM public.chat_messages WHERE chat_id=${o.chatId} AND payload_json->>'uuid'=${m.id} AND event_type LIKE 'media.photo.unlocked.%'`;
    assert.deepEqual(photos.map(row=>row.event_type),['media.photo.unlocked.'+reason]);
   }
  }finally{Object.assign(webCredits,old);}
 });
 await t.test('Base 14, Full and standard VideoPass use the configured CRD prices through debit',async()=>{
  const {config}=await import('../src/config.js');
  const {webCredits}=config;
  const saved={enabled:webCredits.enabled,registrationReward:webCredits.registrationReward};
  Object.assign(webCredits,{enabled:true,registrationReward:2000});
  try{
   for(const [sku,amount] of [['test_base_14',500],['test_full_video',1500],['test_video_pass',400]] as const){
    const o=await owner(true);
    const context=sku==='test_video_pass'?{chat_code:o.code,expected_scene_session_id:o.scene,expected_variant:'standard'}:{};
    if(sku==='test_video_pass')await media(o,false);
    const item=(await service.catalog(o.userId,context.chat_code)).products.find(product=>product.sku===sku);
    assert.ok(item && item.kind!=='credit_topup');
    assert.equal(item.credit_price,amount);
    const receipt=await checkout(o.userId,{...context,sku,settlement:'credits',client_message_id:randomUUID(),
      expected_price:{amount:String(amount),currency:'CRD'}},o.identity);
    assert.ok('purchase_id' in receipt);
    assert.deepEqual(receipt.price,{amount:String(amount),currency:'CRD'});
    const entries=await db`SELECT amount::int FROM app_private.credit_ledger WHERE user_id=${o.userId} AND reason='spend'`;
    assert.deepEqual(entries.map(row=>row.amount),[-amount]);
   }
  }finally{Object.assign(webCredits,saved);}
 });
 const buy=async(o:Awaited<ReturnType<typeof owner>>,sku:string,extra:Record<string,unknown>={})=>{
  const result=await checkout(o.userId,{client_message_id:randomUUID(),chat_code:o.code,sku,provider:'test_video',...extra});
  assert.ok('purchase_id' in result);return result as {purchase_id:string};
 };
 const paid=async(id:string)=>{
  const p=await repo.getById(id);assert.ok(p);
  return service.notification('test_video',JSON.stringify({provider:'test_video',order_id:id,external_payment_id:'external-'+id,external_invoice_id:null,status:'paid',price_amount:p.quote.amount,price_currency:'RUB',pay_amount:p.quote.amount,paid_amount:p.quote.amount}),undefined);
 };
 await t.test('zero-chat subscription checkout, two-tab recovery aliases, renew and Full upgrade use one account entitlement',async()=>{
  const identity={auth_user_id:randomUUID(),is_anonymous:false,display_name:'Account subscription fixture',locale:'en'};
  const userId=(await accounts.bootstrap(identity)).user_id;
  proofs.set(userId,{...identity,auth_methods:['email']});
  await accounts.updateMe(userId,{language:'en'});await accounts.confirmAge(userId);await accounts.acceptTerms(userId);
  const catalog=await service.catalog(userId);assertWebContract('Catalog',catalog);assert.equal(catalog.products.find(p=>p.sku==='test_base_video')!.requires_chat,false);
  assert.equal(catalog.products.some(p=>p.sku==='test_video_pass'),false);
  await assert.rejects(checkout(userId,{client_message_id:randomUUID(),sku:'test_video_pass',provider:'test_video'}),{code:'chat_required'});
  const left={client_message_id:randomUUID(),sku:'test_base_video',provider:'test_video'},right={...left,client_message_id:randomUUID()};
  const purchases=await Promise.all([checkout(userId,left),checkout(userId,right)]);
  assert.ok('purchase_id' in purchases[0]!&&'purchase_id' in purchases[1]!);
  assertWebContract('Purchase',purchases[0]);const id=purchases[0].purchase_id;assert.equal(purchases[1].purchase_id,id);
  const purchase=await repo.getById(id);assert.equal(purchase!.chat_id,null);assert.equal(purchase!.quote.chat_code,null);
  const [token]=await db`SELECT chat_id,payload_json FROM public.interaction_tokens WHERE token=${purchase!.payment_token}`;
  assert.equal(token!.chat_id,null);assert.equal(token!.payload_json.user_id,userId);
  await Promise.all([paid(id),paid(id)]);
  const first=await service.entitlements(userId);assertWebContract('Entitlements',first);assert.equal(first.subscription_active,true);
  assert.equal((await checkout(userId,right) as {purchase_id:string}).purchase_id,id);
  assert.equal((await service.entitlements(userId)).subscription_until,first.subscription_until);
  // Emulate a request whose first lookup preceded the other tab's commit.
  const staleLookup=await repo.createOrGet(userId,right.client_message_id,purchase!.fingerprint,purchase!.quote,purchase!.provider);assert.equal(staleLookup.purchase.purchase_id,id);assert.equal(staleLookup.created,false);
  await assert.rejects(checkout(userId,{...right,sku:'test_full_video'}),{code:'idempotency_conflict'});
  const renew=await checkout(userId,{...left,client_message_id:randomUUID()});assert.ok('purchase_id' in renew);assert.notEqual(renew.purchase_id,id);await paid(renew.purchase_id);
  const renewed=await service.entitlements(userId);assert.ok(Date.parse(renewed.subscription_until!)-Date.parse(first.subscription_until!)>6.99*86400000);
  const upgrade=await checkout(userId,{client_message_id:randomUUID(),sku:'test_full_video',provider:'test_video',subscription_change:'upgrade'});assert.ok('purchase_id' in upgrade);await paid(upgrade.purchase_id);
  const full=await service.entitlements(userId);assert.equal(full.full_active,true);assert.ok(Date.parse(full.subscription_until!)-Date.now()>29.99*86400000);
  const [count]=await db`SELECT count(*) AS n FROM public.chat_state WHERE user_id=${userId}`;assert.equal(Number(count!.n),0);
 });
 await t.test('active Full serializes against Base checkout, preserves paid Base for review and allows a Full renewal',async()=>{
  const o=await owner();
  const baseInput={client_message_id:randomUUID(),sku:'test_base_video',provider:provider.id};
  const base=await checkout(o.userId,baseInput);
  assert.ok('purchase_id' in base);
  const pending=await repo.getById(base.purchase_id);
  assert.ok(pending);
  const {buildWebQuote,purchaseFingerprint}=await import('../src/modules/commerce/webPurchases.js');
  const dormantInput={...baseInput,client_message_id:randomUUID(),chat_code:o.code};
  const dormantQuote=await buildWebQuote(repo,(_user,chat)=>decisions.webProductPlans(chat),o.userId,dormantInput);
  const dormant=await repo.createOrGet(o.userId,dormantInput.client_message_id,purchaseFingerprint(dormantInput,dormantQuote),dormantQuote,provider.id,proofs.get(o.userId));
  const full=await buy(o,'test_full_video');
  const fullRow=(await repo.getById(full.purchase_id))!;
  const payment=(p:typeof pending)=>({provider:p.provider,order_id:p.purchase_id,external_payment_id:'external-'+p.purchase_id,
   external_invoice_id:null,status:'paid' as const,price_amount:p.quote.amount,price_currency:'RUB',
   pay_amount:p.quote.amount,paid_amount:p.quote.amount,pay_currency:'RUB',raw_status:'confirmed'});
  await repo.confirmVerified(full.purchase_id,payment(fullRow));
  let concurrent!:Promise<unknown>;
  await db.begin(async tx=>{
   assert.equal((await tx`SELECT app_private.web_activate_account_subscription(${full.purchase_id}::uuid) AS granted`)[0]!.granted,1);
   const [backend]=await tx`SELECT pg_backend_pid() AS pid`;
   // The Base quote was created before the concurrent Full update became visible.
   concurrent=assert.rejects(repo.createOrGet(o.userId,randomUUID(),pending.fingerprint,pending.quote,pending.provider,proofs.get(o.userId)),{code:'base_unavailable_during_full'});
   let blocked=false;
   for(let attempt=0;attempt<100&&!blocked;attempt++){
    const [lock]=await db`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${backend!.pid}::int=ANY(pg_blocking_pids(pid))) AS blocked`;
    blocked=lock!.blocked===true;
    if(!blocked)await new Promise(resolve=>setTimeout(resolve,15));
   }
   assert.ok(blocked,'the stale checkout must wait for the account owner lock');
  });
  await concurrent;
  for(const chat of [undefined,o.code]){
   await assert.rejects(checkout(o.userId,{...baseInput,chat_code:chat,client_message_id:randomUUID()}),{code:'base_unavailable_during_full'});
  }
  assert.equal((await db`SELECT count(*)::int AS n FROM app_private.web_purchases WHERE user_id=${o.userId}`)[0]!.n,3);
  assert.equal(await repo.claimCreation(dormant.purchase.purchase_id),false);
  const stopped=(await repo.getById(dormant.purchase.purchase_id))!;
  assert.equal(stopped.status,'failed');assert.equal(stopped.external_payment_id,null);
  const original=(await service.entitlements(o.userId)).subscription_until;
  await Promise.all([paid(base.purchase_id),paid(base.purchase_id)]);
  const review=await service.status(o.userId,base.purchase_id);
  assert.equal(review.status,'fulfillment_pending');
  assert.equal(review.review_required,true);
  const held=(await repo.getById(base.purchase_id))!;
  assert.equal(held.error_code,'paid_base_requires_review');
  assert.equal(held.provider_data?.status,'paid');
  await repo.confirmVerified(base.purchase_id,{...payment(pending),status:'pending'});
  assert.equal((await repo.getById(base.purchase_id))?.provider_data?.status,'paid');
  assert.equal((await db`SELECT status FROM public.interaction_tokens WHERE token=${held.payment_token}`)[0]!.status,'paid');
  assert.equal((await service.entitlements(o.userId)).subscription_until,original);
  const renewal=await buy(o,'test_full_video',{subscription_change:'renew'});
  await paid(renewal.purchase_id);
  assert.equal(Date.parse((await service.entitlements(o.userId)).subscription_until!)-Date.parse(original!),30*86400000);
  await db`UPDATE public.users SET subscription_until=now()-interval '1 day' WHERE user_id=${o.userId}`;
  await Promise.all([repo.fulfill(base.purchase_id),service.recoverPending(),paid(base.purchase_id)]);
  const delayed=await service.status(o.userId,base.purchase_id);
  assert.equal(delayed.review_required,true);
  assert.equal((await service.entitlements(o.userId)).subscription_active,false);
  assert.ok(!(await repo.pendingFulfillments()).some(item=>item.purchase_id===base.purchase_id));
 });
 await t.test('Fast Skip is displayed only in Fast and both modes support durable paid and gift resets',async(t)=>{
  const native=process.env.NATIVE_INGRESS_URL;
  const {createWebDeliveryTransport,WebDeliveryWorker}=await import('../src/web/delivery.js');
  if(native)assert.ok(['localhost','127.0.0.1'].includes(new URL(native).hostname),'Local native Web Ingress required');
  const transport=native?createWebDeliveryTransport({url:native,secret:'local-web-fixture-secret',allowLoopbackHttp:true,timeoutMs:15_000}):null;
  // The test drives one polling tick explicitly, after the database's microsecond insertion timestamp.
  const worker=transport?new WebDeliveryWorker({store:accounts,transport,now:()=>new Date(Date.now()+1000)}):null;
  const {webCredits}= (await import('../src/config.js')).config;
  const originalCreditMode=webCredits.enabled,originalGrant=webCredits.registrationReward;
  t.after(()=>{webCredits.enabled=originalCreditMode;webCredits.registrationReward=originalGrant;});
  for(const source of ['fast','roleplay'])for(const form of (native&&source==='fast'?['gift','external','credits']:['gift','external'])){
   const gift=form==='gift',credits=form==='credits';
   webCredits.enabled=credits;
   webCredits.registrationReward=200;
   const o=await owner(credits);
   const [startSnapshot]=await db`SELECT envelope FROM app_private.web_operations WHERE chat_id=${o.chatId} AND action='scene_start'`;
   if(credits){
    assert.ok(startSnapshot);
    assert.equal(startSnapshot.envelope.daily_photo_limit,undefined);
    const [authorization]=await db`SELECT app_private.authorize_daily_photo(${o.chatId},${o.scene},${randomUUID()},${randomUUID()},NULL,${startSnapshot.envelope.daily_photo_limit??null}::integer) AS access`;
    assert.equal(authorization!.access,null);
   }
   await db`UPDATE public.chat_scene_sessions SET scene_mode=${source} WHERE chat_id=${o.chatId} AND scene_session_id=${o.scene}`;
   await db`UPDATE public.users SET entitlements_jsonb=jsonb_set(coalesce(entitlements_jsonb,'{}'::jsonb),'{free_fast_scene_skips}',to_jsonb(${gift?1:0}::int)) WHERE user_id=${o.userId}`;
   const catalog=await service.catalog(o.userId,o.code);
   const offer=catalog.products.find(item=>item.sku==='test_fast_skip');
   assert.equal(Boolean(offer),source==='fast');
   if(offer)assert.equal(offer.free_available,gift);
   const request={client_message_id:randomUUID(),chat_code:o.code,sku:'test_fast_skip',...(credits?{
    settlement:'credits' as const,expected_price:{amount:'120',currency:'CRD'},expected_scene_session_id:o.scene
   }:gift?{}:{provider:provider.id})};
   const receipts=await Promise.all([checkout(o.userId,request,credits?o.identity:undefined),checkout(o.userId,request,credits?o.identity:undefined)]);
   const [receipt,replay]=receipts;
   if('purchase_id' in receipt!){
    assert.ok('purchase_id' in replay!);
    assert.equal(receipt.purchase_id,replay.purchase_id);
    if(!credits)await Promise.all([paid(receipt.purchase_id),paid(receipt.purchase_id)]);
   }else assert.deepEqual(receipt,replay);
   const operations=await db`SELECT envelope FROM app_private.web_operations WHERE chat_id=${o.chatId} AND envelope#>>'{data,entry_mode}'='fast_scene_skip'`;
   assert.equal(operations.length,1);
   const envelope=operations[0]!.envelope;
   assert.equal(envelope.scene_mode,'fast');
   assert.equal(envelope.action,'reset');
   const [token]=await db`SELECT scene_session_id,action_kind,status,amount,currency,payment_source FROM public.interaction_tokens WHERE token=${envelope.data.payment_token}`;
   assert.equal(token!.scene_session_id,o.scene);
   assert.equal(token!.action_kind,gift?'free_fast_scene_skip':'feature_payment');
   if(credits){
    assert.equal(token!.payment_source,'credits');assert.equal(token!.currency,'CRD');assert.equal(token!.amount,120);
    assert.deepEqual(await db`SELECT amount::text AS amount FROM app_private.credit_ledger WHERE user_id=${o.userId} AND reason='spend'`.then(rows=>rows.map(r=>r.amount)),['-120']);
   }
   assert.equal((await db`SELECT count(*)::int AS n FROM app_private.web_purchases WHERE user_id=${o.userId}`)[0]!.n,gift?0:1);
   assert.equal(Number((await service.entitlements(o.userId)).balances.free_fast_scene_skips),0);
   if(worker&&transport){
    // PostgreSQL function statistics distinguish a completed duplicate dispatch
    // from an early HTTP acknowledgement. Enable track_functions=pl on the fixture DB.
    const startCalls=async()=>Number((await db`SELECT coalesce(sum(calls),0) AS n FROM pg_stat_user_functions
      WHERE schemaname='app_private' AND funcname='web_start_scene'`)[0]!.n);
    const before=await startCalls();
    assert.equal(await worker.runOnce(),'delivered');
    const target='fast_scene_skip:'+envelope.data.payment_token;
    async function result(){
     const [row]=await db`SELECT c.active_scene_session_id,s.scene_mode,s.entry_mode,s.scene_start_id,
       (SELECT status FROM app_private.web_operations WHERE event_id=${envelope.event_id}) AS operation,
       (SELECT count(*)::int FROM app_private.engine_event_receipts WHERE source='web' AND event_id=${envelope.event_id}) AS receipts,
       (SELECT count(*)::int FROM public.chat_messages WHERE chat_id=c.chat_id AND source_event_id=${'scene-start:'+envelope.event_id}) AS greetings,
       (SELECT count(*)::int FROM public.chat_scene_sessions WHERE chat_id=c.chat_id AND entry_mode='fast_scene_skip') AS skips,
       (SELECT status FROM public.interaction_tokens WHERE token=${envelope.data.payment_token}) AS token
       FROM public.chat_state c JOIN public.chat_scene_sessions s ON s.scene_session_id=c.active_scene_session_id WHERE c.chat_id=${o.chatId}`;
     return row!;
    }
    const deadline=Date.now()+25_000;
    let row=await result();
    while(row.operation!=='completed' && Date.now()<deadline){
     await new Promise(resolve=>setTimeout(resolve,150));row=await result();
    }
    assert.equal(row.operation,'completed',source+' '+(gift?'gift':'paid')+' native reset');
    assert.equal(row.active_scene_session_id,target);assert.equal(row.scene_mode,'fast');assert.equal(row.entry_mode,'fast_scene_skip');
    assert.ok(row.scene_start_id);assert.equal(row.receipts,1);assert.equal(row.greetings,1);assert.equal(row.skips,1);assert.equal(row.token,'fulfilled');
    await transport.send(envelope);
    const duplicateDeadline=Date.now()+15_000;
    while(await startCalls()<before+2 && Date.now()<duplicateDeadline)await new Promise(resolve=>setTimeout(resolve,150));
    assert.equal(await startCalls(),before+2,'native Ingress must execute both scene-start calls');
    const replay=await checkout(o.userId,request,o.identity);
    if('purchase_id' in receipt!){
     assert.ok('purchase_id' in replay);assert.equal(replay.purchase_id,receipt.purchase_id);
     assert.equal((await service.status(o.userId,receipt.purchase_id)).status,'fulfilled');
    }else assert.deepEqual(replay,receipt);
    assert.deepEqual(await result(),row);
    if(credits)assert.equal((await db`SELECT count(*)::int AS n FROM app_private.credit_ledger WHERE user_id=${o.userId} AND reason='spend'`)[0]!.n,1);
    t.diagnostic(`native ${source} + ${form}: 2 Ingress SQL calls, 1 Fast Skip scene, 1 receipt, 1 greeting, token fulfilled`);
    if(credits && process.env.NATIVE_CREDIT_WRITER==='1'){
     const counts=async()=>await fetch('http://127.0.0.1:55453/counts').then(r=>r.json()) as {writer:number;forbiddenTelegram:number};
     const initial=await counts();
     const turn=await accounts.enqueue(o.userId,o.code,'message',randomUUID(),'The trees in the park look peaceful today.',undefined,o.identity);
     assert.equal(await worker.runOnce(),'delivered');
     const end=Date.now()+60_000;
     let complete=false;
     while(Date.now()<end){
      const [op]=await db`SELECT status FROM app_private.web_operations WHERE event_id=${turn.event_id}`;
      if(op?.status==='completed'){complete=true;break;}
      await new Promise(resolve=>setTimeout(resolve,250));
     }
     assert.ok(complete,'Writer turn is committed in the new Fast scene');
     const visible=await accounts.history(o.userId,o.code);
     assert.ok(visible.messages.some(m=>m.role==='assistant' && m.scene_session_id===target &&
      /breeze|sunlight|small bird|clouds|fountain|fresh air/iu.test(m.text)),'neutral Writer response is available in Web history');
     const final=await counts();assert.ok(final.writer>initial.writer);assert.equal(final.forbiddenTelegram,initial.forbiddenTelegram);
     t.diagnostic(`native CRD Writer turn completed; history on the paid scene; neutral model calls ${final.writer-initial.writer}`);
    }
   }
  }
 });
 await t.test('locale selects presentation providers while hidden supported Web methods execute and recover',async()=>{
  const o=await owner();
  const registry=new PaymentProviderRegistry([{...provider,id:'sbp'},{...provider,id:'nowpayments'},{...provider,id:'stars',platforms:['telegram']}]);
  const {LocalizationService}=await import('../src/localization.js');
  const localization=new LocalizationService({load:async(locale,namespace)=>namespace==='payment_methods'
    ? {web:locale==='ru'?['sbp','nowpayments']:['nowpayments']} : {}},{characterGalleryOrder:[],characterVoteUrl:''});
  const localized=new WebCommerceService(repo,registry,decisions,accounts,localization);
  const methods=async()=>(await localized.catalog(o.userId)).providers;
  assert.deepEqual(await methods(),['nowpayments']);
  const request={client_message_id:randomUUID(),sku:'test_base_video',provider:'sbp'};
  const checkout=await localized.purchase(o.userId,request,proofs.get(o.userId));
  assert.ok('purchase_id' in checkout);
  assert.equal(checkout.provider,'sbp');
  await accounts.updateMe(o.userId,{language:'ru'});
  assert.deepEqual(await methods(),['sbp','nowpayments']);
  await accounts.updateMe(o.userId,{language:'en'});
  assert.equal((await localized.receiptByClient(o.userId,request.client_message_id)).purchase_id,checkout.purchase_id);
  assert.equal((await localized.status(o.userId,checkout.purchase_id)).provider,'sbp');
  for(const incompatible of ['stars','disabled_method']){
   await assert.rejects(localized.purchase(o.userId,{...request,client_message_id:randomUUID(),provider:incompatible},proofs.get(o.userId)),{code:'payment_method_unavailable'});
  }
  assert.equal((await db`SELECT count(*)::int AS n FROM app_private.web_purchases WHERE user_id=${o.userId}`)[0]!.n,1);
 });
 await t.test('receipt lookup recovers a lost checkout acknowledgement using the owner or alias key, with no new order or provider action',async st=>{
  const [{default:Fastify},{registerWebCommerceRoutes},{WebError}]=await Promise.all([import('fastify'),import('../src/web/commerceRoutes.js'),import('../src/web/types.js')]);
  const o=await owner(),foreign=await owner(),client=randomUUID(),alias=randomUUID();
  const ids=await db`SELECT user_id,external_id FROM public.user_identities WHERE user_id IN (${o.userId},${foreign.userId}) AND provider='supabase'`;
  const authFor=(user:string)=>ids.find(row=>row.user_id===user)!.external_id as string;
  const app=Fastify();st.after(()=>app.close());
  registerWebCommerceRoutes(app,{repository:accounts,commerce:service,authenticator:{async verify(header){
   const auth=header==='Bearer owner'?authFor(o.userId):header==='Bearer foreign'?authFor(foreign.userId):null;
   if(!auth)throw new WebError(401,'unauthorized');
   return {auth_user_id:auth,is_anonymous:false,display_name:null,locale:'en',auth_methods:['email']};
  }}});
  const url='/web/commerce/purchases',headers={authorization:'Bearer owner'};
  const read=(key:string,authorization='Bearer owner')=>app.inject({url:url+'?client_message_id='+encodeURIComponent(key),headers:{authorization}});
  const write=(key:string)=>app.inject({method:'POST',url,headers,payload:{client_message_id:key,sku:'test_base_video',provider:'test_video'}});
  const providerCreates=st.mock.method(provider,'create');
  assert.equal((await read(client)).statusCode,404);
  const created=await write(client);assert.equal(created.statusCode,202);
  const id=created.json().purchase_id;assert.ok(id);assert.equal((await write(alias)).json().purchase_id,id);
  const before=await repo.getById(id);
  for(const key of [alias,client,alias]){
   const result=await read(key);assert.equal(result.statusCode,200);assert.equal(result.headers['cache-control'],'no-store');
   assertWebContract('Purchase',result.json());assert.equal(result.json().purchase_id,id);assert.equal(result.json().status,'pending');
  }
  assert.equal((await read(client,'Bearer foreign')).statusCode,404);
  assert.equal((await read(alias,'Bearer foreign')).statusCode,404);
  assert.equal((await app.inject({url:url+'?client_message_id='+alias})).statusCode,401);
  assert.equal((await app.inject({url,headers})).statusCode,400);
  assert.equal((await app.inject({url:url+'?client_message_id='+alias+'&user_id='+o.userId,headers})).statusCode,400);
  assert.equal((await repo.getById(id))!.updated_at,before!.updated_at);
  const [count]=await db`SELECT count(*)::int AS n FROM app_private.web_purchases WHERE user_id=${o.userId}`;assert.equal(count!.n,1);
  assert.equal(providerCreates.mock.callCount(),1);
  await paid(id);assert.equal((await read(alias)).json().status,'fulfilled');
 });
 await t.test('a pre-merge checkout retains both receipt keys and applies a late Full payment once',async(st)=>{
  const source=await owner(),web=await owner(),foreign=await owner();
  const tg=String(7800000000000+Math.floor(Math.random()*100000000));
  const client=randomUUID(),alias=randomUUID();
  const countCreates=st.mock.method(provider,'create');
  await db`INSERT INTO public.user_identities(user_id,provider,external_id) VALUES(${source.userId},'telegram',${tg})`;
  await db`UPDATE public.users SET subscription_sku='test_base_14',subscription_until=now()+interval '10 days' WHERE user_id=${web.userId}`;
  const input={client_message_id:client,sku:'test_full_video',provider:'test_video'};
  const purchase=await checkout(source.userId,input);
  assert.ok('purchase_id' in purchase);
  const id=purchase.purchase_id;
  assert.equal((await checkout(source.userId,{...input,client_message_id:alias}) as {purchase_id:string}).purchase_id,id);
  const original=await repo.getById(id);
  await accounts.bootstrap({...web.identity,auth_methods:['email','telegram'],verified_telegram_id:tg});
  assert.equal((await repo.getOwned(web.userId,id)).user_id,source.userId);
  await assert.rejects(repo.getOwned(foreign.userId,id),{code:'purchase_not_found'});
  for(const key of [client,alias]){
   assert.equal((await repo.findByClient(web.userId,key))?.purchase_id,id);
   assert.equal((await checkout(web.userId,{...input,client_message_id:key}) as {purchase_id:string}).purchase_id,id);
  }
  await paid(id);
  const [first]=await db`SELECT subscription_until::text AS until FROM public.users WHERE user_id=${web.userId}`;
  await paid(id);
  const [after]=await db`SELECT subscription_until::text AS until,subscription_until>now()+interval '39 days' AS kept_base
    FROM public.users WHERE user_id=${web.userId}`;
  assert.deepEqual([after!.until,after!.kept_base],[first!.until,true]);
  assert.equal((await service.entitlements(web.userId)).full_active,true);
  const settled=await repo.getOwned(web.userId,id);
  assert.deepEqual([settled.payment_token,settled.quote,settled.user_id,settled.status],[original!.payment_token,original!.quote,source.userId,'fulfilled']);
  assert.equal(countCreates.mock.callCount(),1);
 });
 await t.test('independent pending Base queues behind the other profile’s Full despite a same-SKU credit receipt',async()=>{
  const source=await owner(),web=await owner(true);
  const tg=String(7800000000000+Math.floor(Math.random()*100000000));
  await db`INSERT INTO public.user_identities(user_id,provider,external_id) VALUES(${source.userId},'telegram',${tg})`;
  const idempotency=randomUUID(),sku='test_base_14';
  const order=await checkout(source.userId,{client_message_id:idempotency,sku,provider:'test_video'});
  assert.ok('purchase_id' in order);
  const prior=await repo.getById(order.purchase_id);
  const [duplicate]=await db`INSERT INTO public.interaction_tokens(token,kind,action_kind,sku,status,payment_source,amount,currency,payload_json)
   VALUES(${'separate-base-'+randomUUID()},'invoice_payload','subscription_payment',${sku},'fulfilled','credits',500,'CRD',
     ${db.json({source:'web',user_id:web.userId,purchase_id:randomUUID()})}) RETURNING token,payload_json`;
  await db`INSERT INTO app_private.web_purchases(purchase_id,user_id,client_id,fingerprint,provider,payment_token,quote,status)
    VALUES(${duplicate!.payload_json.purchase_id},${web.userId},${randomUUID()},'separate-settlement','credits',${duplicate!.token},
       ${db.json({kind:'subscription',sku,amount:'500',currency:'CRD',subscription_days:14})},'fulfilled')`;
  await db`UPDATE public.users SET subscription_sku='test_full_video',subscription_until=now()+interval '15 days',
     subscription_tier='full',subscription_tier_sku='test_full_video' WHERE user_id=${web.userId}`;
  await accounts.bootstrap({...web.identity,auth_methods:['email','telegram'],verified_telegram_id:tg});
  await paid(order.purchase_id);await paid(order.purchase_id);
  const result=await repo.getOwned(web.userId,order.purchase_id);
  assert.deepEqual([result.status,result.error_code,result.quote,result.payment_token],['fulfilled',null,prior!.quote,prior!.payment_token]);
  assert.equal((await service.entitlements(web.userId)).full_active,true);
  const [period]=await db`SELECT p.sku,p.ends_at-p.starts_at=interval '14 days' AS exact
    FROM app_private.account_subscription_periods p WHERE p.user_id=${web.userId} AND p.tier='base'`;
  assert.equal(period?.sku,sku);assert.equal(period?.exact,true);
 });
 await t.test('photo panels preserve native ordering, five-photo limit, locked offers, entitlements and idempotent navigation',async()=>{
  const o=await owner(),foreign=await owner(),signature='panel-'+randomUUID(),common=new MediaCommerceRepository(db);
  const ids=Array.from({length:6},()=>randomUUID());
  for(const id of ids)await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status) VALUES(1,${id},${signature},'fixture',${id+'.png'},'ready')`;
  const input={chat_id:o.chatId,scene_session_id:o.scene,turn_no:0,scene_turn_no:0,media_signature:signature,current_uuid:null,target_message_id:1,base_price_xtr:10,action_kind:'photo_request',requested_action:'photo_request',invoice_token:null,force_deliver_after_payment:false,paid_access_mode:null,callback_valid:true,panel_text:null,panel_entities_json:[]};
  const native=await common.loadMediaContext(input),anchor=(native.next_unseen_json as {uuid:string}).uuid;
  await service.prepareOffer(o.userId,o.code,{media_id:anchor,sku:'test_photo_video',media_signature:signature});
  const panel=(await repo.getOffer(o.userId,o.code,anchor))!.panel_id;
  const initial=await service.photoPanel(o.userId,o.code,anchor);assertWebContract('PhotoPanel',initial);assert.equal(initial.photo_url,null);assert.equal(initial.unlocked,false);
  await assert.rejects(service.photoPanel(foreign.userId,o.code,anchor),{code:'chat_not_found'});
  await assert.rejects(service.photoPanel(o.userId,o.code,anchor,ids.find(id=>id!==anchor)),{code:'media_not_unlocked'});
  await service.unlock(o.userId,o.code,anchor,{client_message_id:randomUUID()});
  const unlocked=[anchor];
  for(let index=1;index<5;index++){
   const request={client_message_id:randomUUID(),action:'photo_regen' as const,current_media_id:unlocked.at(-1)!};
   const more=await service.photoPanelAction(o.userId,o.code,anchor,request);assert.ok(more.offer);assert.equal('photo_url' in more.offer,false);
   assert.deepEqual(await service.photoPanelAction(o.userId,o.code,anchor,request),more);
   const next=more.offer.media_id;assert.equal(unlocked.includes(next),false);
   assert.equal((await repo.getOffer(o.userId,o.code,next))!.panel_id,panel);
   assert.equal((await service.photoPanel(o.userId,o.code,next)).photo_url,null);
   if(index===3){
    await assert.rejects(service.unlock(o.userId,o.code,next,{client_message_id:randomUUID()}),{code:'payment_required'});
    const purchase=await service.unlock(o.userId,o.code,next,{client_message_id:randomUUID(),provider:'test_video'},proofs.get(o.userId));assert.ok('purchase_id' in purchase);await paid(purchase.purchase_id);
   }else{
    if(index===4)await db`UPDATE public.users SET subscription_sku='test_base_video',subscription_until=now()+interval '1 day' WHERE user_id=${o.userId}`;
    const access=await service.unlock(o.userId,o.code,next,{client_message_id:randomUUID()});assert.equal('unlocked' in access&&access.unlocked,true);
   }
   unlocked.push(next);
  }
  const ready=await service.photoPanel(o.userId,o.code,anchor,unlocked.at(-1));assert.equal(ready.actions.more,false);assert.equal(ready.actions.next,true);
  const {WebRepository}=await import('../src/modules/chats/webRepository.js');
  const {events}=await new WebRepository(db).events(o.userId,o.code);
  for(const id of unlocked){
   const offerEvent=events.find(e=>e.type==='media_offer'&&e.data.media_id===id);
   const unlockEvent=events.find(e=>e.type==='media_unlocked'&&e.data.media_id===id);
   assert.ok(offerEvent&&unlockEvent,'both offer and successful unlock must exist, including paid regen');
   for(const e of [offerEvent,unlockEvent]){
    assert.equal(e.data.panel_id,String(panel));assert.equal(e.data.panel_media_id,anchor);
    assert.equal(e.data.anchor_message_id,'t:0');assert.equal(e.data.scene_session_id,o.scene);
   }
   assert.equal('photo_url' in offerEvent.data,false);assert.ok(unlockEvent.data.photo_url);
  }
  await assert.rejects(service.photoPanelAction(o.userId,o.code,anchor,{client_message_id:randomUUID(),action:'photo_regen'}),{code:'photo_unavailable'});
  const context=await common.loadMediaContext({...input,target_message_id:panel});
  const ordered=(context.unlocked_items_json as {uuid:string}[]).map(item=>item.uuid);assert.equal(ordered.length,5);
  await db`UPDATE public.users SET subscription_until=now()-interval '1 day' WHERE user_id=${o.userId}`;
  const request={client_message_id:randomUUID(),action:'photo_prev' as const,current_media_id:ordered[0]!};
  const previous=await service.photoPanelAction(o.userId,o.code,anchor,request);assert.equal(previous.media_id,ordered.at(-1));assert.ok(previous.photo_url);
  assert.deepEqual(await service.photoPanelAction(o.userId,o.code,anchor,request),previous);
  await assert.rejects(service.photoPanelAction(o.userId,o.code,anchor,{...request,action:'photo_next'}),{code:'idempotency_conflict'});
  assert.equal((await service.photoPanelAction(o.userId,o.code,anchor,{client_message_id:randomUUID(),action:'photo_next',current_media_id:ordered.at(-1)!})).media_id,ordered[0]);
  const gallery=await service.gallery(o.userId,o.code);assertWebContract('Gallery',gallery);
  assert.equal(gallery.media.length,unlocked.length);
  assert.ok(gallery.media.every(item=>'panel_media_id' in item&&item.panel_media_id===anchor&&
    'panel_id' in item&&item.panel_id===String(panel)&&'scene_session_id' in item&&item.scene_session_id===o.scene));
  const [count]=await db`SELECT count(*) AS n FROM public.chat_messages WHERE chat_id=${o.chatId} AND event_type='media.photo.viewed.nav'`;assert.equal(Number(count!.n),2);
  await db`UPDATE public.chat_state SET active_scene_session_id=NULL WHERE chat_id=${o.chatId}`;
  assert.equal((await service.photoPanel(o.userId,o.code,anchor)).actions.more,false);
  assert.equal((await service.photoPanelAction(o.userId,o.code,anchor,{client_message_id:randomUUID(),action:'photo_next',current_media_id:ordered[0]!})).media_id,ordered[1]);
  await assert.rejects(service.photoPanelAction(o.userId,o.code,anchor,{client_message_id:randomUUID(),action:'photo_regen'}),{code:'stale_scene'});
 });
 await t.test('paid one-video survives scene change, duplicate confirmation, and fixed panel delivery',async()=>{
  const o=await owner(),m=await media(o);const p=await buy(o,'test_video_unlock',{media_id:m.id});
  const next='video-web-'+randomUUID();await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${o.chatId},${next},'roleplay',1)`;
  await db`UPDATE public.chat_state SET active_scene_session_id=${next} WHERE chat_id=${o.chatId}`;
  await paid(p.purchase_id);await Promise.all([paid(p.purchase_id),paid(p.purchase_id)]);
  const stored=await repo.getById(p.purchase_id);assert.ok(stored?.quote.payload?.video_delivery_id);const id=String(stored.quote.payload.video_delivery_id);
  const rows=await db`SELECT * FROM app_private.video_deliveries WHERE payment_token=${stored.payment_token}`;assert.equal(rows.length,1);assert.equal(rows[0]!.video_id,m.vid);assert.equal(Number(rows[0]!.photo_message_id),m.panel);assert.equal(rows[0]!.scene_session_id,o.scene);
  assert.equal((await service.videoAccess(o.userId,id)).status,'queued');assert.equal(signed,0);
  await db`UPDATE app_private.video_deliveries SET eligible_at=clock_timestamp()-interval '1 second' WHERE delivery_id=${id}`;
  assert.equal((await service.videoAccess(o.userId,id)).status,'delivered');assert.equal(signed,1);
  assert.equal((await service.status(o.userId,p.purchase_id)).status,'fulfilled');
  await assert.rejects(service.videoAccess('u0000000',id));
  const transcript=await accounts.history(o.userId,o.code);assert.equal(transcript.messages.filter(message=>message.id==='v:'+id).length,0);
  assert.equal((await service.gallery(o.userId,o.code)).video_deliveries?.some(delivery=>delivery.delivery_id===id),true);
  const [attempts]=await db`SELECT attempts FROM app_private.video_deliveries WHERE delivery_id=${id}`;
  await db`UPDATE app_private.video_deliveries SET delivered_at=clock_timestamp()-interval '35 days' WHERE delivery_id=${id}`;
  await db`UPDATE public.users SET subscription_until=now()-interval '1 day' WHERE user_id=${o.userId}`;
  assert.equal((await service.videoAccess(o.userId,id)).status,'delivered');
  const [replayed]=await db`SELECT attempts FROM app_private.video_deliveries WHERE delivery_id=${id}`;assert.equal(replayed!.attempts,attempts!.attempts);
  assert.equal((await new WebRepository(db).history(o.userId,o.code)).messages.filter(message=>message.id==='v:'+id).length,0);

 });
 await t.test('VideoPass opens this scene before the limit, includes available video and expires on replacement',async()=>{
  const o=await owner(),m=await media(o);const p=await buy(o,'test_video_pass');await paid(p.purchase_id);
  const purchase=await repo.getById(p.purchase_id);assert.equal(purchase!.status,'fulfilled');assert.equal(purchase!.quote.payload!.purchase_variant,'standard');
  const [count]=await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE payment_token=${purchase!.payment_token}`;assert.equal(count!.n,0);
  const available=await service.videoAvailability(o.userId,o.code,m.id);assert.equal(available.video_pass_active,true);assert.equal(available.full_active,false);
  const [s]=await db`SELECT * FROM app_private.scene_entitlements(${o.chatId},${o.scene})`;
  assert.ok(s!.scene_access_active);assert.ok(s!.video_pass_valid_until);assert.equal(s!.scene_unlock_active,false);
  const requested=await service.requestVideo(o.userId,o.code,m.id,'pass-request');const same=await service.requestVideo(o.userId,o.code,m.id,'pass-request');assert.equal(same.delivery_id,requested.delivery_id);
  const next='video-web-'+randomUUID();await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${o.chatId},${next},'roleplay',1)`;await db`UPDATE public.chat_state SET active_scene_session_id=${next} WHERE chat_id=${o.chatId}`;
  const [ctx]=await db`SELECT public.media_video_context(${o.chatId},${next},1,${m.signature},${m.panel}) AS value`;assert.equal(ctx!.value.video_pass_active,false);
 });
 await t.test('a gift VideoPass works from the scene menu before a photo is opened and replays after the plan disappears',async()=>{
  const o=await owner(),id=randomUUID(),loc='menu'+id.replaceAll('-',''),signature=loc+'_close_sitting_dress_front';
  await db`UPDATE public.chat_scene_sessions SET entry_scene_start_hint_json=${db.json({location:loc,pose:'sitting',clothes:'dress',partner_position:'front'})} WHERE chat_id=${o.chatId}`;
  await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status) VALUES(1,${id},${signature},'fixture',${id+'.png'},'ready')`;
  await db`INSERT INTO public.video_catalog(character_i,media_signature,source_photo_uuid,storage_path,status) VALUES(1,${signature},${id},${id+'.mp4'},'ready')`;
  await db`UPDATE public.users SET entitlements_jsonb='{"free_video_passes":1,"free_video_unlocks":1}' WHERE user_id=${o.userId}`;
  assert.equal((await service.catalog(o.userId,o.code)).products.find(p=>p.sku==='test_video_pass')?.free_available,true);
  const input={client_message_id:randomUUID(),sku:'test_video_pass',chat_code:o.code,provider:'test_video'};
  const results=await Promise.all([checkout(o.userId,input),checkout(o.userId,input)]);
  assert.deepEqual(results[0],{available:true,fulfilled:true,feature_key:'video_pass'});assert.deepEqual(results[1],results[0]);
  assert.deepEqual(await checkout(o.userId,input),results[0]);
  assert.equal((await service.catalog(o.userId,o.code)).products.some(p=>p.sku==='test_video_pass'),false);
  await assert.rejects(checkout(o.userId,{...input,sku:'test_scene_unlock'}),{code:'idempotency_conflict'});
  const [rights]=await db`SELECT * FROM app_private.scene_entitlements(${o.chatId},${o.scene})`;
  assert.equal(rights!.video_pass_active,true);assert.equal(rights!.scene_access_active,true);
  const [row]=await db`SELECT entitlements_jsonb FROM public.users WHERE user_id=${o.userId}`;
  assert.deepEqual(row!.entitlements_jsonb,{free_video_passes:0,free_video_unlocks:1});
  for(const [n] of [await db`SELECT count(*)::int AS n FROM app_private.web_purchases WHERE user_id=${o.userId}`,
   await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE user_id=${o.userId}`])assert.equal(n!.n,0);
 });
 await t.test('matching video gift supersedes checkout and duplicate commands share one debit and receipt',async()=>{
  const o=await owner(),m=await media(o);
  await db`UPDATE public.users SET entitlements_jsonb='{"free_video_passes":1,"free_video_unlocks":1}' WHERE user_id=${o.userId}`;
  const input={client_message_id:randomUUID(),chat_code:o.code,sku:'test_video_unlock',media_id:m.id,video_id:m.vid,provider:'test_video'};
  const [one,two]=await Promise.all([checkout(o.userId,input),checkout(o.userId,input)]);
  assert.ok('video_delivery_id' in one&&one.video_delivery_id);assert.equal('purchase_id' in one,false);assert.deepEqual(two,one);
  assert.deepEqual(await checkout(o.userId,input),one);
  const [row]=await db`SELECT entitlements_jsonb FROM public.users WHERE user_id=${o.userId}`;
  assert.deepEqual(row!.entitlements_jsonb,{free_video_passes:1,free_video_unlocks:0});
  const [count]=await db`SELECT count(*)::int AS n FROM app_private.web_purchases WHERE user_id=${o.userId}`;assert.equal(count!.n,0);
  await assert.rejects(checkout(o.userId,{...input,video_id:randomUUID()}),{code:'idempotency_conflict'});
  const [receipt]=await db`SELECT t.action_kind,t.status,t.payload_json FROM public.interaction_tokens t JOIN app_private.video_deliveries d ON d.payment_token=t.token WHERE d.user_id=${o.userId}`;
  assert.equal(receipt!.action_kind,'free_video_unlock');assert.equal(receipt!.status,'fulfilled');assert.equal(receipt!.payload_json.video_id,m.vid);
 });
 await t.test('gift pass and Full deliver distinct clips in one panel, recover both receipts and hide the paired photo until reveal',async()=>{
  for(const mode of ['gift_pass','full']){
   const o=await owner(),m=await media(o),paired=randomUUID(),second=randomUUID();
   await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status) VALUES(1,${paired},${m.signature},'fixture',${paired+'.png'},'ready')`;
   await db`INSERT INTO public.video_catalog(video_id,character_i,media_signature,source_photo_uuid,storage_path,status) VALUES(${second},1,${m.signature},${paired},${second+'.mp4'},'ready')`;
   if(mode==='full')await db`UPDATE public.users SET subscription_sku='test_full_video',subscription_tier_sku='test_full_video',subscription_tier='full',subscription_until=now()+interval '1 day' WHERE user_id=${o.userId}`;
   else await db`UPDATE public.users SET entitlements_jsonb='{"free_video_passes":1}' WHERE user_id=${o.userId}`;
   const before=await service.videoAvailability(o.userId,o.code,m.id);
   assert.equal(before.video_id,m.vid);assert.equal(before.gift_available,mode==='gift_pass');assert.equal(before.direct_available,true);
   const firstKey=randomUUID();
   const [first,retry]=await Promise.all([service.requestVideo(o.userId,o.code,m.id,firstKey,m.vid),service.requestVideo(o.userId,o.code,m.id,firstKey,m.vid)]);
   assert.equal(retry.delivery_id,first.delivery_id);
   assert.equal((await service.videoAvailability(o.userId,o.code,m.id)).animation_available,false);
   await db`UPDATE app_private.video_deliveries SET eligible_at=now()-interval '1 second' WHERE delivery_id=${first.delivery_id}`;
   await service.videoAccess(o.userId,first.delivery_id);
   const next=await service.videoAvailability(o.userId,o.code,m.id);assert.equal(next.animation_available,true);assert.equal(next.video_id,second);
   const galleryPhoto=(await service.gallery(o.userId,o.code)).media.find(photo=>photo.media_id===m.id);
   assert.ok(galleryPhoto&&'animation_available' in galleryPhoto&&galleryPhoto.animation_available);
   await assert.rejects(service.requestVideo(o.userId,o.code,m.id,randomUUID(),m.vid),{code:'stale_video_offer'});
   const delivery=await service.requestVideo(o.userId,o.code,m.id,randomUUID(),second);
   assert.notEqual(delivery.delivery_id,first.delivery_id);assert.equal(delivery.same_photo,false);assert.equal(delivery.source_photo_uuid,null);assert.equal(delivery.source_photo_url,null);
   assert.equal((await service.videoAccess(o.userId,delivery.delivery_id)).source_photo_url,null);
   await db`UPDATE app_private.video_deliveries SET source_photo_reveal_at=now()-interval '1 second' WHERE delivery_id=${delivery.delivery_id}`;
   const revealed=await service.videoAccess(o.userId,delivery.delivery_id);assert.equal(revealed.status,'queued');assert.equal(revealed.source_photo_uuid,paired);assert.ok(revealed.source_photo_url?.includes(paired));assert.equal('video_url' in revealed,false);
   await db`UPDATE app_private.video_deliveries SET eligible_at=now()-interval '1 second' WHERE delivery_id=${delivery.delivery_id}`;
   if(mode==='full'){
    // Loss of the Gateway process after claiming must not strand this Web receipt.
    await db`SELECT public.media_claim_video_delivery(${delivery.delivery_id},${randomUUID()})`;
    assert.equal((await service.videoAccess(o.userId,delivery.delivery_id)).status,'sending');
    await db`UPDATE app_private.video_deliveries SET updated_at=now()-interval '3 minutes' WHERE delivery_id=${delivery.delivery_id}`;
   }
   assert.equal((await service.videoAccess(o.userId,delivery.delivery_id)).status,'delivered');
   assert.equal((await service.videoAvailability(o.userId,o.code,m.id)).animation_available,false);
   await assert.rejects(service.requestVideo(o.userId,o.code,m.id,randomUUID(),second),{code:'video_unavailable'});
   assert.deepEqual((await service.gallery(o.userId,o.code)).video_deliveries.map(d=>d.video_id),[m.vid,second]);
   const [photos]=await db`SELECT count(*)::int AS n FROM public.chat_messages WHERE chat_id=${o.chatId} AND event_type LIKE 'media.photo.unlocked.%'`;
   assert.equal(photos!.n,1);
   assert.equal((await service.videoAccess(o.userId,first.delivery_id)).status,'delivered');
   if(mode==='full'){
    await db`UPDATE app_private.web_media_offers SET panel_id=panel_id-1000000 WHERE chat_id=${o.chatId}`;
    const orphaned=await accounts.history(o.userId,o.code);
    assert.deepEqual(orphaned.messages.filter(message=>message.media_kind==='video').map(message=>message.video_delivery_id),[first.delivery_id,delivery.delivery_id]);
    assert.equal((await service.gallery(o.userId,o.code)).video_deliveries.length,2);
   }
   const [payments]=await db`SELECT count(*)::int AS n FROM app_private.web_purchases WHERE user_id=${o.userId}`;assert.equal(payments!.n,0);
  }
 });
 if(process.env.MP_VIDEO_BROWSER==='1')await t.test('Chromium plays two Web deliveries through HTTP Gateway and PostgreSQL, including a retried request and refresh',async()=>{
  const o=await owner();
  await db`UPDATE public.chat_state SET current_turn_no=1,scene_turn_no=1 WHERE chat_id=${o.chatId}`;
  await db`INSERT INTO public.chat_turns(chat_id,scene_session_id,n,scene_turn_no,message_type,user_message,assistant_text)
   VALUES(${o.chatId},${o.scene},1,1,'text','Show the clip','Here is the photo for this turn.')`;
  const m=await media(o);
  const browser=await import(new URL('./support/webVideoBrowser.mjs',import.meta.url).href);
  await browser.run({db,accounts,decisions,providers:service.providers,o,m});
 });
 await t.test('credits buy current photo, scene, discounted VideoPass and video; concrete photo gift survives',async()=>{
  const {config}=await import('../src/config.js');
  const saved={...config.webCredits};
  Object.assign(config.webCredits,{enabled:true,registrationReward:5000});
  try {
   const o=await owner();
   const [auth]=await db.unsafe("SELECT external_id FROM public.user_identities WHERE user_id=$1 AND provider='supabase'",[o.userId]);
   const proof={auth_user_id:auth!.external_id as string,is_anonymous:false,auth_methods:['email' as const],display_name:null,locale:'en'};
   await accounts.bootstrap(proof);
   const m=await media(o,false);
   const purchase=(sku:string,price:number,extra:Record<string,unknown>={})=>checkout(o.userId,{sku,chat_code:o.code,settlement:'credits',expected_price:{amount:String(price),currency:'CRD'},expected_scene_session_id:o.scene,client_message_id:randomUUID(),...extra},proof);
   const balance=()=>repo.creditState(o.userId,proof);
   const count=async()=>Number((await db.unsafe("SELECT count(*)::int AS n FROM app_private.credit_ledger WHERE user_id=$1 AND reason='spend'",[o.userId]))[0]!.n);
   await assert.rejects(service.unlock(o.userId,o.code,m.id,{client_message_id:randomUUID()}),{code:'payment_required'});
   await assert.rejects(purchase('test_photo_video',99,{media_id:m.id}),{code:'price_changed'});
   await assert.rejects(purchase('test_photo_video',40,{media_id:m.id,expected_scene_session_id:'replaced'}),{code:'stale_scene'});
   await assert.rejects(checkout(o.userId,{chat_code:o.code,media_id:m.id,sku:'test_photo_video',provider:provider.id,settlement:'external',client_message_id:randomUUID()},proof),{code:'credits_required'});
   assert.equal((await balance()).balance,5000);
   const catalog=(await service.catalog(o.userId,o.code)).products;
   for(const [sku,amount] of [['test_photo_video',40],['test_scene_unlock',200],['test_video_unlock',160]] as const){
    const item=catalog.find(p=>p.sku===sku);
    assert.ok(item && item.kind!=='credit_topup');
    assert.equal(item.credit_price,amount);
   }
   const [offer]=await db`SELECT conditions->'price' AS price FROM app_private.web_media_offers WHERE user_id=${o.userId} AND media_id=${m.id}::uuid`;
   assert.deepEqual(offer?.price,{amount:'40',currency:'CRD'});
   const photo=await purchase('test_photo_video',40,{media_id:m.id});
   assert.ok('purchase_id' in photo);assert.equal(photo.status,'fulfilled');
   assert.equal((await balance()).balance,4960);
   const viewed=await service.unlock(o.userId,o.code,m.id,{client_message_id:randomUUID()});
   assert.ok('unlocked' in viewed && viewed.unlocked);
   assert.ok((await service.gallery(o.userId,o.code)).media.some(item=>item.media_id===m.id && item.unlocked));
   const scene=await purchase('test_scene_unlock',200);assert.ok('purchase_id' in scene);assert.equal(scene.status,'fulfilled');
   const variant=(await service.catalog(o.userId,o.code)).products.find(plan=>plan.feature_key==='video_pass');
   assert.ok(variant);assert.equal(variant.purchase_variant,'scene_unlock_upgrade');
   assert.equal(variant.credit_price,250);
   const videoOffer={expected_variant:'scene_unlock_upgrade',media_id:m.id};
   await assert.rejects(purchase('test_video_pass',250,videoOffer),{code:'stale_video_offer'});
   await assert.rejects(purchase('test_video_unlock',160,{media_id:m.id}),{code:'stale_video_offer'});
   const replacement=randomUUID();
   await db`UPDATE public.video_catalog SET status='draft' WHERE video_id=${m.vid}`;
   await db`INSERT INTO public.video_catalog(video_id,character_i,media_signature,source_photo_uuid,storage_path,status)
     VALUES(${replacement},1,${m.signature},${m.id},${replacement+'.mp4'},'ready')`;
   await assert.rejects(purchase('test_video_pass',250,{...videoOffer,video_id:m.vid}),{code:'stale_video_offer'});
   assert.equal(await count(),2);
   const intent=randomUUID();
   const pass=await purchase('test_video_pass',250,{...videoOffer,video_id:replacement,client_message_id:intent});
   assert.ok('purchase_id' in pass);assert.ok(['fulfilled','fulfillment_pending'].includes(pass.status));
   assert.ok(pass.video_delivery_id);
   await assert.rejects(purchase('test_video_pass',250,{...videoOffer,client_message_id:intent}),{code:'idempotency_conflict'});
   assert.equal((await balance()).balance,4510);
   assert.equal(await count(),3);
   const other=await accounts.createChat(o.userId,2,'roleplay',randomUUID());
   const [chat]=await db.unsafe('SELECT chat_id FROM public.chat_state WHERE chat_code=$1',[other.chat.chat_code]);
   const otherScene='credit-gift-'+randomUUID();
   await db.unsafe("INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES($1,$2,'roleplay',2)",[chat!.chat_id,otherScene]);
   await db.unsafe('UPDATE public.chat_state SET active_scene_session_id=$2,current_turn_no=0,scene_turn_no=0 WHERE chat_id=$1',[chat!.chat_id,otherScene]);
   const mediaId=randomUUID(),signature='fixture'+mediaId.replaceAll('-','')+'_close_sitting_dress_front';
   await db.unsafe("INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status) VALUES(2,$1,$2,'fixture',$3,'ready')",[mediaId,signature,mediaId+'.png']);
   await service.prepareOffer(o.userId,other.chat.chat_code,{media_id:mediaId,sku:'test_photo_video',media_signature:signature});
   await db.unsafe("UPDATE public.users SET entitlements_jsonb=jsonb_set(coalesce(entitlements_jsonb,'{}'),'{free_photo_unlocks}','1'::jsonb) WHERE user_id=$1",[o.userId]);
   const gift=await service.unlock(o.userId,other.chat.chat_code,mediaId,{client_message_id:randomUUID()});
   assert.ok('unlocked' in gift&&gift.unlocked);
   assert.equal(await count(),3);
   const [remaining]=await db.unsafe("SELECT entitlements_jsonb->>'free_photo_unlocks' AS gifts FROM public.users WHERE user_id=$1",[o.userId]);
   assert.equal(remaining!.gifts,'0');
  }finally{Object.assign(config.webCredits,saved);}
 });
 await t.test('legacy action receipt is preserved across flags, late payment after credit spend is held for review',async()=>{
  const {config}=await import('../src/config.js');
  const saved={...config.webCredits};
  try{
   const o=await owner(),m=await media(o);
   const legacy={sku:'test_video_unlock',media_id:m.id,video_id:m.vid,chat_code:o.code,client_message_id:randomUUID(),provider:provider.id};
   const first=await checkout(o.userId,legacy);assert.ok('purchase_id' in first);
   const row=await repo.getById(first.purchase_id);assert.ok(row);
   Object.assign(config.webCredits,{enabled:true,registrationReward:3000});
   const [auth]=await db.unsafe("SELECT external_id FROM public.user_identities WHERE user_id=$1 AND provider='supabase'",[o.userId]);
   const identity={auth_user_id:auth!.external_id as string,is_anonymous:false,auth_methods:['google' as const],display_name:null,locale:'en'};
   await accounts.bootstrap(identity);
   const client={...legacy,client_message_id:randomUUID(),provider:undefined,settlement:'credits' as const,expected_scene_session_id:o.scene,expected_price:{amount:'160',currency:'CRD'}};
   const retry=await checkout(o.userId,legacy,identity);assert.ok('purchase_id' in retry);assert.equal(retry.purchase_id,first.purchase_id);
   await assert.rejects(checkout(o.userId,client,identity),{code:'purchase_pending'});
   await service.notification(provider.id,JSON.stringify({provider:provider.id,order_id:row.purchase_id,external_payment_id:row.external_payment_id,external_invoice_id:null,
    status:'expired',price_currency:'RUB',price_amount:'100',pay_amount:'100',paid_amount:'0',raw_status:'expired'}),undefined);
   const video=await checkout(o.userId,client,identity);assert.ok('purchase_id' in video);assert.ok(video.video_delivery_id);
   await paid(first.purchase_id);
   const late=await service.status(o.userId,first.purchase_id);assert.equal(late.review_required,true);
   const [count]=await db.unsafe('SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE user_id=$1',[o.userId]);assert.equal(count!.n,1);
   const base=await checkout(o.userId,{sku:'test_base_video',settlement:'credits',expected_price:{amount:'750',currency:'CRD'},client_message_id:randomUUID()},identity);
   assert.ok('purchase_id' in base);assert.equal(base.status,'fulfilled');
   const catalog=await service.catalog(o.userId);
   const full=catalog.products.find(product=>product.sku==='test_full_video');
   assert.ok(full?.upgrade&&'credit_price' in full && full.credit_price);
   assert.equal(full.credit_price,759);
   assert.ok('credit_upgrade' in full);
   assert.equal(full.credit_upgrade?.price.amount,'759');
   const upgrade={sku:'test_full_video',settlement:'credits' as const,expected_price:{amount:String(full.credit_price),currency:'CRD'},client_message_id:randomUUID(),subscription_change:'upgrade' as const};
   const receipt=await checkout(o.userId,upgrade,identity);assert.ok('purchase_id' in receipt);assert.equal(receipt.status,'fulfilled');
   const rights=await service.entitlements(o.userId,identity);assert.equal(rights.full_active,true);
   assert.equal((await repo.creditState(o.userId,identity)).balance,3000-160-750-full.credit_price);
  }finally{Object.assign(config.webCredits,saved);}
 });
 await t.test('paid scene upgrade freezes its independent RUB quote across retry, config and scene changes',async()=>{
  const o=await owner();await media(o);
  const catalog=await service.catalog(o.userId,o.code);
  assert.ok(catalog.products.some(item=>item.feature_key==='scene_unlock'));
  assert.equal(catalog.products.find(item=>item.feature_key==='video_pass')?.purchase_variant,'standard');
  const scene=await buy(o,'test_scene_unlock');await paid(scene.purchase_id);
  const before=await repo.getById(scene.purchase_id);
  const after=await service.catalog(o.userId,o.code);
  assert.equal(after.products.some(item=>item.feature_key==='scene_unlock'),false);
  const offer=after.products.find(item=>item.feature_key==='video_pass')!;
  assert.equal(offer.purchase_variant,'scene_unlock_upgrade');assert.equal(offer.price?.amount,'167');assert.equal(offer.original_price?.amount,'333');
  const p=await buy(o,'test_video_pass');
  const purchase=await repo.getById(p.purchase_id);
  assert.equal(purchase!.quote.amount_xtr,46);assert.equal(purchase!.quote.payload?.paid_scene_unlock_token,before!.payment_token);
  const [snap]=await db`SELECT payload_json,amount,currency FROM public.interaction_tokens WHERE token=${purchase!.payment_token}`;
  assert.deepEqual([snap!.amount,snap!.currency,snap!.payload_json.purchase_variant,snap!.payload_json.original_amount,
    snap!.payload_json.discount_percent,snap!.payload_json.final_amount,snap!.payload_json.pass_only],[167,'RUB','scene_unlock_upgrade',333,50,167,true]);
  const {config}=await import('../src/config.js');
  const plan=config.MEDIA_ACTION_PLANS_JSON.find(item=>item.feature_key==='video_pass')!;
  const saved=plan.scene_unlock_upgrade;
  try {
   delete plan.scene_unlock_upgrade;
   const next='upgrade-next-'+randomUUID();
   await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${o.chatId},${next},'roleplay',1)`;
   await db`UPDATE public.chat_state SET active_scene_session_id=${next} WHERE chat_id=${o.chatId}`;
   await Promise.all([paid(p.purchase_id),paid(p.purchase_id)]);
   const closed=await repo.getById(p.purchase_id);
   assert.equal(closed!.status,'fulfillment_pending');assert.equal(closed!.error_code,'paid_scene_requires_review');
   const [flags]=await db`SELECT scene_access_unlocked_at,scene_access_payment_token FROM public.chat_scene_sessions WHERE chat_id=${o.chatId} AND scene_session_id=${o.scene}`;
   assert.ok(flags!.scene_access_unlocked_at);assert.equal(flags!.scene_access_payment_token,before!.payment_token);
   const [other]=await db`SELECT scene_access_unlocked_at FROM public.chat_scene_sessions WHERE chat_id=${o.chatId} AND scene_session_id=${next}`;
   assert.equal(other!.scene_access_unlocked_at,null);
   const [passes]=await db`SELECT count(*)::int AS n FROM app_private.video_scene_passes WHERE user_id=${o.userId} AND scene_session_id=${o.scene}`;
   assert.equal(passes!.n,0);assert.equal((await repo.getById(p.purchase_id))!.quote.amount,'167');
  }finally{plan.scene_unlock_upgrade=saved;}
 });
 await t.test('failed and expired confirmations grant nothing and late pending notifications never reopen the checkout',async()=>{
  for(const terminal of ['failed','expired']){
   const o=await owner(),m=await media(o),p=await buy(o,'test_video_unlock',{media_id:m.id});
   const purchase=await repo.getById(p.purchase_id),amount=purchase!.quote.amount;
   const notification={provider:'test_video',order_id:p.purchase_id,external_payment_id:'external-'+p.purchase_id,external_invoice_id:null,
    price_currency:'RUB',price_amount:amount,pay_amount:amount,paid_amount:'0'};
   const notify=(status:string)=>service.notification('test_video',JSON.stringify({...notification,status}),undefined);
   assert.equal((await service.status(o.userId,p.purchase_id)).status,'pending');
   assert.equal((await notify(terminal)).status,terminal);
   assert.equal((await notify('pending')).status,terminal);assert.equal((await notify(terminal)).status,terminal);
   await assert.rejects(notify('paid'),{code:'insufficient_provider_payment'});
   const status=await service.status(o.userId,p.purchase_id);
   assert.equal(status.status,terminal);assert.equal(status.video_delivery_id,null);
   const [row]=await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE user_id=${o.userId}`;assert.equal(row!.n,0);
  }
 });
 await t.test('temporary delivery failure preserves confirmed VideoPass rights while fulfillment retries the same snapshot',async(st)=>{
  const o=await owner(),m=await media(o),p=await buy(o,'test_video_pass',{media_id:m.id});
  const fail=st.mock.method(access,'prepare',async()=>{throw Error('fixture: delivery unavailable');});
  await paid(p.purchase_id);
  const pending=await repo.getById(p.purchase_id);
  assert.equal(pending!.status,'fulfillment_pending');assert.equal(pending!.error_code,'video_delivery_pending');
  const [receipt]=await db`SELECT t.status,s.scene_access_active FROM public.interaction_tokens t
    CROSS JOIN LATERAL app_private.scene_entitlements(t.chat_id,t.scene_session_id) s WHERE t.token=${pending!.payment_token}`;
  assert.equal(receipt!.status,'paid');assert.ok(receipt!.scene_access_active);
  const competingStars=randomUUID();
  await db`INSERT INTO public.interaction_tokens(token,kind,chat_id,scene_session_id,action_kind,payment_source,sku,
    amount,amount_xtr,currency,status,payload_json)
    VALUES(${competingStars},'invoice_payload',${o.chatId},${o.scene},'feature_payment','stars','test_video_unlock',
      10,10,'XTR','invoice_sent',${db.json({feature_key:'video_unlock',video_id:m.vid,user_id:o.userId})})`;
  const [reservation]=await db`SELECT app_private.competing_credit_payment(${competingStars}) AS reserved`;
  assert.equal(reservation!.reserved,true);
  fail.mock.restore();
  const recovered=await service.status(o.userId,p.purchase_id);
  assert.ok(recovered.video_delivery_id);assert.equal(recovered.purchase_id,p.purchase_id);
  const [count]=await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE payment_token=${pending!.payment_token}`;
  assert.equal(count!.n,1);
 });
 await t.test('two separate paid checkouts for one panel persist a review marker without a second delivery',async()=>{
  const o=await owner(),m=await media(o);
  const first=await buy(o,'test_video_unlock',{media_id:m.id}),second=await buy(o,'test_video_pass',{media_id:m.id});
  await paid(first.purchase_id);await paid(second.purchase_id);
  const status=await service.status(o.userId,second.purchase_id);assert.equal(status.review_required,true);assert.equal(status.video_delivery_id,null);
  assert.equal((await repo.getById(second.purchase_id))!.error_code,'duplicate_payment_requires_review');
  await paid(second.purchase_id);assert.equal((await service.status(o.userId,second.purchase_id)).review_required,true);
  await repo.bindCheckout(second.purchase_id,{external_id:'external-'+second.purchase_id,external_kind:'payment',checkout_url:'https://example.invalid/pay',expires_at:null});
  assert.equal((await service.status(o.userId,second.purchase_id)).review_required,true);
  assert.equal((await repo.pendingFulfillments()).some(p=>p.purchase_id===second.purchase_id),false);
  const [count]=await db`SELECT count(*)::integer AS n FROM app_private.video_deliveries WHERE chat_id=${o.chatId}`;assert.equal(count!.n,1);
  assert.equal((await service.videoAvailability(o.userId,o.code,m.id)).video_pass_active,true);
 });
 await t.test('Base with a scene VideoPass can upgrade from the profile and the panel keeps its existing offers',async()=>{
  const o=await owner(),m=await media(o);
  await paid((await buy(o,'test_base_video')).purchase_id);
  await paid((await buy(o,'test_video_pass')).purchase_id);
  const view=await service.videoAvailability(o.userId,o.code,m.id);
  assert.equal(view.video_pass_active,true);assert.equal(view.direct_available,true);
  const catalog=await service.catalog(o.userId,o.code);
  const full=catalog.products.find(p=>p.sku==='test_full_video')!;
  assert.equal(full.subscription_action,'upgrade');assert.equal(full.show_in_panel,false);
  assert.equal(full.upgrade?.price.amount,'499');
  assert.equal(catalog.products.find(p=>p.sku==='test_base_video')?.subscription_action,'renew');
  const upgraded=await buy(o,'test_full_video',{subscription_change:'upgrade'});
  assert.equal((await repo.getById(upgraded.purchase_id))!.quote.amount,full.upgrade!.price.amount);
  await paid(upgraded.purchase_id);assert.equal((await service.entitlements(o.userId)).full_active,true);
  const updated=await service.catalog(o.userId,o.code);
  assert.equal(updated.products.find(p=>p.sku==='test_base_video')!.subscription_action,undefined);
  assert.equal(updated.products.find(p=>p.sku==='test_full_video')!.subscription_action,'renew');
 });
 await t.test('Full upgrade replaces active Base with new 30 days and duplicate receipt does not extend',async()=>{
  const o=await owner();await db`UPDATE public.users SET subscription_sku='test_base_video',subscription_until=now()+interval '60 days' WHERE user_id=${o.userId}`;
  const p=await buy(o,'test_full_video',{subscription_change:'upgrade'});const quote=(await repo.getById(p.purchase_id))!.quote;assert.equal(quote.amount,'499');assert.equal(quote.amount_xtr,59);
  await paid(p.purchase_id);const [one]=await db`SELECT subscription_until,subscription_tier,extract(epoch FROM subscription_until-now())/86400 AS days FROM public.users WHERE user_id=${o.userId}`;
  assert.ok(Number(one!.days)>29.99&&Number(one!.days)<=30.001);assert.equal(one!.subscription_tier,'full');
  await paid(p.purchase_id);const [two]=await db`SELECT subscription_until FROM public.users WHERE user_id=${o.userId}`;assert.deepEqual(two!.subscription_until,one!.subscription_until);
  const m=await media(o);assert.equal((await service.videoAvailability(o.userId,o.code,m.id)).full_active,true);
 });
 await t.test('history hydrates only the panels touched by a page, with original anchors and authorized photos',async()=>{
  const o=await owner();
  const [root,child,locked,telegram,skip,start]=await (async()=>{
   const photos=[];
   for(let i=0;i<6;i++)photos.push(await media(o,false));
   return photos as [Awaited<ReturnType<typeof media>>,Awaited<ReturnType<typeof media>>,Awaited<ReturnType<typeof media>>,
    Awaited<ReturnType<typeof media>>,Awaited<ReturnType<typeof media>>,Awaited<ReturnType<typeof media>>];
  })();
  const time='2026-10-03T12:00:00Z';
  await db`UPDATE app_private.web_media_offers SET turn_no=4,created_at=${time}::timestamptz WHERE media_id=${root.id}`;
  await db`UPDATE app_private.web_media_offers SET panel_id=${root.panel},turn_no=11,created_at=${time}::timestamptz+interval '1 second'
   WHERE media_id IN (${child.id},${locked.id})`;
  const photo=async(mediaId:string,panel:number,turn:number,source:'web'|'telegram',action_kind:string,seconds:number)=>{
   await db`INSERT INTO public.chat_messages(chat_id,scene_session_id,turn_no,seq_in_turn,sender_type,direction,source,message_type,event_type,payload_json,created_at)
    VALUES(${o.chatId},${o.scene},${turn},1,'assistant','outbound',${source},'photo',
    ${action_kind==='scene_start'?'media.photo.viewed.nav':'media.photo.unlocked.free'},
    ${db.json({uuid:mediaId,panel_message_id:panel,action_kind})},${time}::timestamptz+${seconds}*interval '1 second')`;
  };
  const reply=async(turn:number,text:string,seconds:number)=>db`INSERT INTO public.chat_messages
   (chat_id,scene_session_id,turn_no,seq_in_turn,sender_type,direction,source,message_text,created_at)
   VALUES(${o.chatId},${o.scene},${turn},2,'assistant','outbound','web',${text},${time}::timestamptz+${seconds}*interval '1 second')`;
  await reply(4,'The original panel anchor',2);
  await photo(root.id,root.panel,4,'web','photo_request',3);
  await photo(start.id,start.panel,5,'web','scene_start',4);
  await photo(skip.id,skip.panel,6,'web','fast_scene_skip',5);
  await photo(telegram.id,telegram.panel,7,'telegram','photo_request',6);
  await reply(11,'A subsequent reply',7);
  await photo(child.id,root.panel,11,'web','photo_request',8);
  const full=await service.gallery(o.userId,o.code);
  const matches=(rows:Awaited<ReturnType<typeof accounts.history>>['panel_media'])=>{
   assert.equal(rows.length,3);
   assert.deepEqual(new Set(rows.map(row=>row.media_id)),new Set([root.id,child.id,locked.id]));
   for(const row of rows){
    assert.equal(row.panel_id,String(root.panel));assert.equal(row.panel_media_id,root.id);assert.equal(row.anchor_message_id,'t:4');
    assert.equal(row.scene_session_id,o.scene);
    const inGallery=full.media.find(m=>m.media_id===row.media_id&&m.panel_id===row.panel_id);
    assert.equal(row.unlocked,inGallery?.unlocked);
    if(row.media_id===locked.id){assert.equal(row.unlocked,false);assert.ok(!('photo_url' in row));}
    else assert.ok(row.unlocked&&row.photo_url?.includes(row.media_id));
   }
  };
  let page=await accounts.history(o.userId,o.code,undefined,1);
  assertWebContract('History',page);
  assert.equal(page.messages[0]?.media_id,child.id);assert.equal(page.messages[0]?.panel_id,String(root.panel));matches(page.panel_media);
  for(const expected of ['t:11',telegram.id,skip.id,start.id,root.id,'t:4']){
   assert.ok(page.next_before);
   page=await accounts.history(o.userId,o.code,page.next_before,1);
   const message=page.messages[0]!;
   assert.equal(message.media_id??message.id,expected);
   if(expected==='t:4'||expected===root.id)matches(page.panel_media);
   else{
    assert.deepEqual(page.panel_media,[]);
    if(message.media_kind==='photo')assert.equal(message.panel_id,null);
   }
  }
  assert.equal(page.next_before,null);
 });
 await t.test('mixed text, delivered photo and video history paginates without gaps at PostgreSQL microsecond precision',async()=>{
  const o=await owner(),m=await media(o),p=await buy(o,'test_video_unlock',{media_id:m.id});await paid(p.purchase_id);
  const stored=await repo.getById(p.purchase_id),delivery=String(stored!.quote.payload!.video_delivery_id);
  await db`UPDATE app_private.video_deliveries SET eligible_at=now()-interval '1 second' WHERE delivery_id=${delivery}`;await service.videoAccess(o.userId,delivery);
  await db`UPDATE app_private.video_deliveries SET requested_photo_uuid=NULL WHERE delivery_id=${delivery}`;
  const time='2026-11-03T12:00:00.123456Z';
  const operation=await accounts.enqueue(o.userId,o.code,'message','repeated-hello','Hello');
  await db`INSERT INTO public.chat_messages(chat_id,scene_session_id,turn_no,seq_in_turn,sender_type,direction,source,message_text,source_event_id,created_at)
   VALUES(${o.chatId},${o.scene},1,1,'user','inbound','web','Hello',${operation.event_id},${time}::text::timestamptz)`;
  await db`INSERT INTO public.chat_messages(chat_id,scene_session_id,turn_no,seq_in_turn,sender_type,direction,source,message_type,event_type,message_text,payload_json,created_at)
   VALUES(${o.chatId},${o.scene},1,2,'assistant','outbound','web','photo','media.photo.unlocked.free','A photo',${db.json({uuid:m.id,panel_message_id:m.panel})},${time}::text::timestamptz+interval '1 microsecond')`;
  await db`UPDATE app_private.video_deliveries SET delivered_at=${time}::text::timestamptz+interval '2 microseconds' WHERE delivery_id=${delivery}`;
  const complete=await accounts.history(o.userId,o.code);assert.deepEqual(complete.messages.slice(0,3).map(message=>message.media_kind??'text'),['text','photo','video']);
  assert.deepEqual(complete.messages.slice(0,3).map(message=>message.created_at),['2026-11-03T12:00:00.123456Z','2026-11-03T12:00:00.123457Z','2026-11-03T12:00:00.123458Z']);
  assert.ok(complete.messages[1]!.photo_url?.includes(m.id));assert.equal(complete.messages[1]!.text,'A photo');assert.equal(complete.messages[0]!.client_message_id,'repeated-hello');
  const ids:string[]=[];let before:string|undefined;
  do {const page=await accounts.history(o.userId,o.code,before,1);ids.push(...page.messages.map(message=>message.id));before=page.next_before??undefined;}while(before);
  assert.equal(new Set(ids).size,complete.messages.length,JSON.stringify({ids,expected:complete.messages.map(message=>message.id)}));assert.deepEqual(ids.reverse(),complete.messages.map(message=>message.id));
  await assert.rejects(accounts.history('u0000000',o.code),{code:'chat_not_found'});
 });
 await t.test('EN NOWPayments invoice, signed confirmation and duplicate IPN fulfill the same paid delivery once',async()=>{
  const [{NowPaymentsProvider,canonicalNowPaymentsJson},{LocalizationService},{LocalizationRepository}]=await Promise.all([import('../src/payments/nowpayments.js'),import('../src/localization.js'),import('../src/localizationRepository.js')]);
  const o=await owner(),m=await media(o);let creations=0;
  const ipnSecret='synthetic-ipn-secret',invoiceId=String(Date.now())+String(Math.floor(Math.random()*1000)).padStart(3,'0'),paymentId=invoiceId+'1';
  const provider=new NowPaymentsProvider({apiKey:'synthetic-key',ipnSecret,callbackUrl:'https://gateway.example/web/commerce/nowpayments/ipn',successUrl:'https://frontend.example',cancelUrl:'https://frontend.example',fetchImpl:async(url,init)=>{
   assert.equal(String(url),'https://api.nowpayments.io/v1/invoice');creations++;
   const body=JSON.parse(String(init?.body));return Response.json({id:invoiceId,order_id:body.order_id,price_amount:String(body.price_amount),price_currency:body.price_currency,invoice_url:'https://nowpayments.io/payment/?iid='+invoiceId});
  }});
  const localization=new LocalizationService(new LocalizationRepository(db),{characterGalleryOrder:[],characterVoteUrl:''});
  const commerce=new WebCommerceService(repo,new PaymentProviderRegistry([provider]),decisions,accounts,localization);
  const catalog=await commerce.catalog(o.userId,o.code);assert.deepEqual(catalog.providers,['nowpayments']);
  const input={client_message_id:randomUUID(),chat_code:o.code,sku:'test_video_unlock',media_id:m.id,provider:'nowpayments'};
  const first=await commerce.purchase(o.userId,input,proofs.get(o.userId));assert.ok('purchase_id' in first);const id=first.purchase_id;
  assert.equal((await commerce.status(o.userId,id)).status,'pending');assert.equal((await commerce.purchase(o.userId,input) as {purchase_id:string}).purchase_id,id);assert.equal(creations,1);
  const explicit={...input,client_message_id:randomUUID(),video_id:m.vid};
  const same=await commerce.purchase(o.userId,explicit,proofs.get(o.userId));assert.ok('purchase_id' in same);assert.equal(same.purchase_id,id);assert.equal(creations,1);
  await assert.rejects(commerce.purchase(o.userId,{...explicit,video_id:randomUUID()}),{code:'idempotency_conflict'});
  const quote=(await repo.getById(id))!.quote;
  const notification={order_id:id,invoice_id:invoiceId,payment_id:paymentId,payment_status:'finished',price_amount:quote.amount,price_currency:'rub',pay_amount:'0.001',actually_paid:'0.001',pay_currency:'btc'};
  const raw=JSON.stringify(notification),signature=createHmac('sha512',ipnSecret).update(canonicalNowPaymentsJson(notification)).digest('hex');
  await commerce.notification('nowpayments',raw,signature);await commerce.notification('nowpayments',raw,signature);
  const stored=await repo.getById(id),delivery=String(stored!.quote.payload!.video_delivery_id);
  assert.equal(stored!.external_invoice_id,invoiceId);assert.equal(stored!.external_payment_id,paymentId);
  const [count]=await db`SELECT count(*)::int AS count FROM app_private.video_deliveries WHERE payment_token=${stored!.payment_token}`;assert.equal(count!.count,1);
  await db`UPDATE app_private.video_deliveries SET eligible_at=now()-interval '1 second' WHERE delivery_id=${delivery}`;await commerce.videoAccess(o.userId,delivery);
  assert.equal((await commerce.status(o.userId,id)).status,'fulfilled');assert.equal(creations,1);
  await assert.rejects(commerce.notification('nowpayments',raw,'0'.repeat(128)),{code:'invalid_ipn_signature'});
 });

});
