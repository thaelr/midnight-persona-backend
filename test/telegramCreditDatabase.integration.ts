import assert from 'node:assert/strict';
import test from 'node:test';
import {randomInt,randomUUID} from 'node:crypto';
import postgres from 'postgres';
import {installTestEnv,testTelegramUxCopy} from './testEnv.js';
import {creditPackageFixture,setMediaPlanFixture} from './support/commerceConfig.js';

test('Telegram credit settlement in PostgreSQL',async t=>{
  const url=process.env.TEST_DATABASE_URL;
  assert.ok(url && ['localhost','127.0.0.1'].includes(new URL(url).hostname) && new URL(url).pathname.endsWith('_test'));
  installTestEnv();
  process.env.DATABASE_URL=url;
  process.env.MEDIA_VIDEO_ENABLED='true';
  process.env.SCENE_ACCESS_DAYS='3';
  process.env.WEB_CREDIT_TOPUP_PROVIDERS='nowpayments';
  process.env.WEB_CREDIT_PACKAGES_JSON=JSON.stringify(creditPackageFixture);
  const plan={amount_xtr:10,amount_rub:15,amount_crd:70,title:'Test purchase',description:'Fixture',label:'Buy',button_text:'Buy'};
  setMediaPlanFixture('subscriptions',[{...plan,sku:'tg_crd_sub',tier:'base',days:7},
    {...plan,sku:'tg_crd_full',tier:'full',days:30,amount_xtr:30,amount_crd:140}]);
  setMediaPlanFixture('photos',[{...plan,sku:'tg_crd_photo'}]);
  setMediaPlanFixture('actions',[{...plan,sku:'tg_crd_scene',feature_key:'scene_unlock'},
    {...plan,sku:'tg_crd_skip',feature_key:'fast_scene_skip'},
    {...plan,sku:'tg_crd_video',feature_key:'video_unlock'},
    {...plan,sku:'tg_crd_pass',feature_key:'video_pass',
      scene_unlock_upgrade:{amount_xtr:6,amount_rub:9,amount_crd:40,discount_percent:0}}]);
  const [{MediaCommerceRepository},{WebCommerceRepository},{buildWebQuote},{resolveWebProductPlans},{VideoCommerceRepository}]=await Promise.all([
    import('../src/application/mediaCommerceRepository.js'),import('../src/modules/commerce/webPurchaseRepository.js'),
    import('../src/modules/commerce/webPurchases.js'),import('../src/modules/products/webProductPlans.js'),import('../src/modules/media/videoRepository.js')]);
  const db=postgres(url,{max:12,prepare:false,onnotice:()=>{}});t.after(()=>db.end());
  const runtime=postgres(url,{max:12,prepare:false,onnotice:()=>{},connection:{options:'-c role=service_role'}});
  t.after(()=>runtime.end());
  assert.equal((await runtime`SELECT current_user`)[0]!.current_user,'service_role');
  const telegram=new MediaCommerceRepository(runtime),web=new WebCommerceRepository(runtime);
  const videos=new VideoCommerceRepository(runtime);
  async function setup(balance=300,webConsent=true){
    const tg=randomInt(1100000000,1800000000),chat=tg+2000000000,scene=randomUUID();
    const [owner]=await db`INSERT INTO public.users(display_name,language,language_confirmed_at,age_confirmed_at,terms_accepted_at)
      VALUES('Test Telegram wallet','en',now(),CASE WHEN ${webConsent} THEN now() END,CASE WHEN ${webConsent} THEN now() END) RETURNING user_id`;
    const user=String(owner!.user_id);
    await db`INSERT INTO public.user_identities(user_id,provider,external_id) VALUES(${user},'telegram',${String(tg)})`;
    const [routing]=await db`INSERT INTO public.chat_state(chat_id,source,source_user_id,user_id,character_i,selected_character_i,is_active,active_scene_session_id)
      VALUES(${chat},'telegram',${tg},${user},1,1,true,${scene}) RETURNING chat_code`;
    await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${chat},${scene},'roleplay',1)`;
    if(balance) await db`SELECT app_private.credit_append(${user},${balance}::bigint,'registration',${'fixture:'+user},NULL,NULL,'{}')`;
    return {tg,chat,scene,user,code:String(routing!.chat_code)};
  }
  type Fixture=Awaited<ReturnType<typeof setup>>;
  async function availableClip(f:Fixture) {
    const loc='fixture'+randomUUID().replaceAll('-',''),photo=randomUUID(),video=randomUUID();
    const signature=loc+'_close_sitting_dress_front';
    await db`UPDATE public.chat_scene_sessions SET entry_scene_start_hint_json=${db.json({location:loc,pose:'sitting',clothes:'dress',partner_position:'front'})}
      WHERE chat_id=${f.chat} AND scene_session_id=${f.scene}`;
    await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status)
      VALUES(1,${photo},${signature},'media_bucket',${photo+'.jpg'},'ready')`;
    await db`INSERT INTO public.video_catalog(video_id,character_i,media_signature,source_photo_uuid,storage_path,status)
      VALUES(${video},1,${signature},${photo},${video+'.mp4'},'ready')`;
    await videos.storePanel(f.chat,444,{inline_keyboard:[]},signature,photo);
    return {requested_photo_uuid:photo,current_uuid:photo,source_photo_uuid:photo,media_signature:signature,video_id:video};
  }
  async function sibling(f:Fixture,character=2):Promise<Fixture> {
    const chat=randomInt(4200000000,4900000000),scene=randomUUID();
    const [routing]=await db`INSERT INTO public.chat_state(chat_id,source,source_user_id,user_id,character_i,selected_character_i,is_active,active_scene_session_id)
      VALUES(${chat},'telegram',${f.tg},${f.user},${character},${character},true,${scene}) RETURNING chat_code`;
    await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${chat},${scene},'roleplay',${character})`;
    return {...f,chat,scene,code:String(routing!.chat_code)};
  }
  async function webIdentity(f:Fixture):Promise<import('../src/web/types.js').WebIdentity>{
    const auth=randomUUID();
    await db`INSERT INTO public.user_identities(user_id,provider,external_id) VALUES(${f.user},'supabase',${auth})`;
    return {auth_user_id:auth,is_anonymous:false,auth_methods:['email'],display_name:'Fixture',locale:'en'};
  }
  async function intent(f:Fixture,feature='scene_unlock',overrides:Record<string,unknown>={}){
    const token=randomUUID(),subscription=feature==='base';
    const sku=subscription?'tg_crd_sub':feature==='video_pass'?'tg_crd_pass':feature==='video_unlock'?'tg_crd_video':'tg_crd_scene';
    const payload={user_id:f.user,telegram_chat_id:f.tg,target_message_id:444,sku,feature_key:feature,
      action_kind:'commerce_credit_pay',surface:subscription?'subscription':'chat',quoted_crd:70,original_amount_crd:70,
      subscription_days:subscription?7:null,subscription_tier:subscription?'base':null,subscription_change:subscription?'renew':null,...overrides};
    await db`INSERT INTO public.interaction_tokens(token,chat_id,kind,scene_session_id,turn_no,action_kind,payload_json)
      VALUES(${token},${f.chat},'button_callback',${f.scene},1,'commerce_credit_pay',${db.json(payload as never)})`;
    return {callback_token:token,chat_id:f.chat,telegram_chat_id:f.tg,target_message_id:444};
  }
  async function stars(f:Fixture,subscriptionOffer?:string){
    const token=randomUUID();
    await db`INSERT INTO public.interaction_tokens(token,chat_id,kind,scene_session_id,turn_no,status,action_kind,payment_source,sku,amount,amount_xtr,currency,payload_json)
      VALUES(${token},${f.chat},'invoice_payload',${f.scene},1,'invoice_sent',${subscriptionOffer?'subscription_payment':'feature_payment'},'stars',
      ${subscriptionOffer?'tg_crd_sub':'tg_crd_scene'},10,10,'XTR',
      ${db.json({idempotency_key:subscriptionOffer??token,feature_key:subscriptionOffer?'base':'scene_unlock',subscription_tier:subscriptionOffer?'base':null,user_id:f.user})})`;
    return token;
  }
  const confirm=(f:Fixture,token:string,action='feature_payment')=>telegram.markInvoicePaid({token,chat_id:f.chat,expected_kind:'invoice_payload',expected_action_kind:action,
    payment_source:'stars',telegram_payment_charge_id:'charge-'+token,provider_payment_charge_id:'provider-'+token,payment_currency:'XTR',payment_total_amount:10});
  const spend=async(f:Fixture)=>Number((await db`SELECT count(*) n FROM app_private.credit_ledger WHERE user_id=${f.user} AND reason='spend'`)[0]!.n);
  await t.test('CRD top-up hint is capped across real checkouts and Telegram characters',async scenario=>{
    const {MediaCommerceDecisionService}=await import('../src/application/mediaCommerceDecision.js');
    const hint='Top up your credits on the web by card or crypto';
    const insufficient='Not enough credits. One balance for bot and web. Top up on the web by card or crypto.';
    const copy={...testTelegramUxCopy,commerce_ui:{...testTelegramUxCopy.commerce_ui,credit_topup_hint:hint,credit_insufficient:insufficient}};
    const service=new MediaCommerceDecisionService(telegram,{
      async createStarsInvoice(input){return {invoice_link:'https://t.me/fixture/'+input.payload};},
    },null,videos,undefined,{async getTelegramCopy(){return copy;}});
    const first=await setup(0),second=await sibling(first),other=await setup(0),panel=444;
    const counter=async(tg:number)=>Number((await db`SELECT shown_count FROM app_private.telegram_credit_topup_hint WHERE telegram_user_id=${tg}`)[0]?.shown_count??0);
    const context=(f:Fixture)=>({chat_id:f.chat,source_user_id:f.tg,telegram_chat_id:f.tg,scene_session_id:f.scene,
      target_message_id:panel,turn_no:1,scene_turn_no:1,commerce_capabilities_version:1 as const});
    const click=(f:Fixture,data:string,rawData=data,rawSender=f.tg,logger?:Pick<Console,'warn'>)=>{
      const id=randomUUID();
      return service.evaluate({...context(f),event_type:'callback_query.received',callback_data:data,callback_query_id:id,inbound_message_id:panel,
        raw_update:{callback_query:{id,data:rawData,from:{id:rawSender},message:{message_id:panel,chat:{id:f.tg,type:'private'}}}}},logger);
    };
    const skipOffer=async(f:Fixture)=>{
      const offer=await service.evaluate({...context(f),interaction_mode:'feature_offer',feature_key:'fast_scene_skip',scene_mode:'roleplay'});
      const reveal=offer.token_rows?.find(row=>row.action_kind==='reveal_feature_payment_options');
      assert.ok(reveal);
      assert.equal(await counter(f.tg),0);
      return reveal.token;
    };
    const firstSkip=await skipOffer(first),secondSkip=await skipOffer(second),otherSkip=await skipOffer(other);
    const subscription=await service.evaluate({...context(second),interaction_mode:'subscription_offer',
      subscription_offer_reason:'subscription_command',idempotency_key:randomUUID()});
    const purchase=subscription.commerce_capabilities?.products.find(p=>p.sku==='tg_crd_sub');
    assert.ok(purchase?.callback_data&&purchase.credit_payment);
    const scene=subscription.commerce_capabilities?.products.find(p=>p.feature_key==='scene_unlock');
    assert.ok(scene?.callback_data&&scene.credit_payment);
    const finalized=await service.evaluate({...context(second),interaction_mode:'finalize_subscription_offer',offer_message_id:panel,
      subscription_invoice_tokens:subscription.subscription_invoice_tokens,
      subscription_credit_tokens:subscription.subscription_credit_tokens});
    assert.equal(finalized.operation,'subscription_offer_finalized');
    const refresh=subscription.commerce_capabilities?.controls.refresh;
    assert.ok(refresh);

    const invalid=await click(first,'missing-token');
    assert.equal(invalid.callback_valid,false);
    assert.equal((await click(first,firstSkip,'synthetic-other-button')).callback_answer_text,'');
    assert.equal((await click(first,firstSkip,firstSkip,other.tg)).callback_answer_text,'');
    assert.equal((await click(second,refresh)).callback_answer_text,'');
    assert.equal(await counter(first.tg),0);

    const reveal=await click(first,firstSkip);
    assert.equal(reveal.callback_answer_text,hint);
    assert.equal(reveal.callback_show_alert,false);
    assert.equal(reveal.telegram_credit_ui?.topup_url,undefined);
    assert.ok(reveal.credit_payment);
    const shortfall=await click(first,reveal.credit_payment.callback_data);
    assert.equal(shortfall.callback_answer_text,insufficient);
    assert.equal(shortfall.callback_show_alert,true);
    assert.equal(await spend(first),0);
    assert.equal(await counter(first.tg),1);

    const sub=await click(second,purchase.callback_data,`ui:chat:${purchase.callback_data}`);
    assert.equal(sub.commerce_capabilities?.selected_purchase?.sku,purchase.sku);
    assert.equal(sub.callback_answer_text,hint);
    const unlock=await click(second,scene.callback_data,`ui:chat:${scene.callback_data}`);
    assert.equal(unlock.commerce_capabilities?.selected_purchase?.purchase_context,'access_only');
    assert.equal(unlock.callback_answer_text,hint);
    assert.equal((await click(second,secondSkip)).callback_answer_text,'');
    assert.equal(await counter(first.tg),3);
    assert.equal((await click(other,otherSkip)).callback_answer_text,hint);
    assert.equal(await counter(other.tg),1);

    const otherOffer=await service.evaluate({...context(other),interaction_mode:'subscription_offer',
      subscription_offer_reason:'subscription_command',idempotency_key:randomUUID()});
    const openCatalog=otherOffer.commerce_capabilities?.controls.subscriptions;
    assert.ok(openCatalog);
    const entry=await telegram.loadCallbackToken(openCatalog,other.chat);
    assert.equal(entry?.action_kind,'commerce_subscriptions');
    assert.equal(entry?.payload_json?.selected_sku,undefined);
    const catalog=await click(other,openCatalog);
    assert.equal(catalog.operation,'subscription_offer_ready');
    assert.equal(catalog.commerce_capabilities?.selected_purchase,undefined);
    assert.equal(catalog.commerce_capabilities?.products.filter(p=>p.subscription_tier&&p.credit_payment).length,2);
    assert.equal(catalog.callback_answer_text,hint);
    assert.equal(catalog.callback_show_alert,false);
    assert.equal(await counter(other.tg),2);

    const warnings:unknown[]=[];
    const unavailable=scenario.mock.method(telegram,'claimTelegramCreditTopupHint',async()=>{throw new Error('fixture database failure');});
    const checkout=await click(other,otherSkip,otherSkip,other.tg,{warn(details){warnings.push(details);}});
    unavailable.mock.restore();
    assert.equal(checkout.callback_answer_text,'');
    assert.ok(checkout.credit_payment);
    assert.equal(warnings.length,1);
    assert.equal(await counter(other.tg),2);

    const concurrent=randomInt(5100000000,5500000000);
    const claims=await Promise.all(Array.from({length:12},()=>telegram.claimTelegramCreditTopupHint(concurrent)));
    assert.equal(claims.filter(Boolean).length,3);
    assert.equal(await counter(concurrent),3);
    assert.equal(await telegram.claimTelegramCreditTopupHint(concurrent),false);
    const localeRows=await db`SELECT locale,copy_json #>> '{commerce_ui,credit_topup_hint}' AS hint
      FROM public.ui_localizations WHERE namespace='telegram' AND locale IN ('ar','en','ru') ORDER BY locale`;
    assert.deepEqual(localeRows.map(row=>[row.locale,row.hint]),[
      ['ar','يمكنك شحن رصيدك عبر الويب بالبطاقة أو العملات الرقمية'],
      ['en',hint],
      ['ru','Кредиты можно пополнить в вебе картой или криптой'],
    ]);
    const [permissions]=await db`SELECT c.relrowsecurity AS rls,
      has_any_column_privilege('anon',c.oid,'SELECT,INSERT,UPDATE') AS anon,
      has_any_column_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE') AS authenticated,
      has_column_privilege('service_role',c.oid,'telegram_user_id','UPDATE') AS can_reassign,
      has_table_privilege('service_role',c.oid,'DELETE') AS can_delete
      FROM pg_class c WHERE c.oid='app_private.telegram_credit_topup_hint'::regclass`;
    assert.deepEqual({...permissions},{rls:true,anon:false,authenticated:false,can_reassign:false,can_delete:false});
  });
  await t.test('a paid VideoPass reserves its included rights only in its scene, until its three-day grant expires',async()=>{
    const f=await setup(500),other=await sibling(f),clip=await availableClip(f);
    const pass=await intent(f,'video_pass',{...clip,purchase_variant:'standard',purchase_context:'access_and_video'});
    const oldStars=await stars(f);
    const broad=await telegram.debitTelegramCredits(pass);
    await assert.rejects(telegram.debitTelegramCredits(await intent(f)),/purchase_pending/);
    await assert.rejects(telegram.debitTelegramCredits(await intent(f,'video_unlock',{...clip,purchase_context:'access_and_video'})),/purchase_pending/);
    assert.equal(await telegram.hasCompetingCreditPayment(oldStars),true);
    assert.equal((await confirm(f,oldStars))?.failure_reason,'duplicate_payment_requires_review');
    assert.ok((await telegram.debitTelegramCredits(await intent(other))).debited);
    assert.equal(await spend(f),2);
    assert.equal(await videos.activateVideoPass(broad.payment_token,f.chat),1);
    assert.equal((await db`SELECT status FROM public.interaction_tokens WHERE token=${broad.payment_token}`)[0]!.status,'paid');
    await db`UPDATE app_private.video_scene_passes SET created_at=now()-interval '4 days' WHERE payment_token=${broad.payment_token}`;
    assert.ok((await telegram.debitTelegramCredits(await intent(f))).debited);
  });
  await t.test('pending account-only Web Base and Full reserve the entitlements included in each subscription across chats',async()=>{
    for (const full of [false,true]){
      const f=await setup(500),other=await sibling(f),clip=await availableClip(f),identity=await webIdentity(f);
      const quote=await buildWebQuote(web,(_,id)=>resolveWebProductPlans(telegram,videos,id),f.user,
        {sku:full?'tg_crd_full':'tg_crd_sub',settlement:'credits'});
      assert.equal(quote.chat_id,null);
      const receipt=await web.createOrGet(f.user,randomUUID(),randomUUID(),quote,'credits',identity);
      assert.equal(receipt.purchase.status,'paid');
      await assert.rejects(telegram.debitTelegramCredits(await intent(other)),/purchase_pending/);
      const photo=randomUUID();
      await db`INSERT INTO public.interaction_tokens(token,kind,chat_id,scene_session_id,action_kind,payment_source,amount,currency,status,sku,payload_json)
        VALUES(${photo},'invoice_payload',${other.chat},${other.scene},'photo_payment','stars',10,'XTR','invoice_sent','tg_crd_photo',
        ${db.json({idempotency_key:photo,user_id:f.user})})`;
      assert.equal(await telegram.hasCompetingCreditPayment(photo),true);
      const video=await intent(f,'video_unlock',{...clip,purchase_context:'access_and_video'});
      if(full){
        await assert.rejects(telegram.debitTelegramCredits(await intent(other,'base')),/purchase_pending/);
        await assert.rejects(telegram.debitTelegramCredits(video),/purchase_pending/);
        await assert.rejects(telegram.debitTelegramCredits(await intent(f,'video_pass',{purchase_variant:'standard',purchase_context:'access_only'})),/purchase_pending/);
        assert.equal(await spend(f),1);
      } else {
        const fullPrice=await intent(other,'base',{sku:'tg_crd_full',feature_key:'full',subscription_tier:'full',
          subscription_days:30,quoted_crd:140,original_amount_crd:140});
        await assert.rejects(telegram.debitTelegramCredits(fullPrice),/purchase_pending/);
        assert.ok((await telegram.debitTelegramCredits(video)).debited);assert.equal(await spend(f),2);
      }
    }
  });
  await t.test('a pending paid scene protects its upgrade quote and a paid Stars scene prevents issuing a duplicate external Web checkout',async()=>{
    const f=await setup(500);await availableClip(f);
    const narrow=await telegram.debitTelegramCredits(await intent(f));
    const pass=await intent(f,'video_pass',{purchase_variant:'standard',purchase_context:'access_only'});
    await assert.rejects(telegram.debitTelegramCredits(pass),/purchase_pending/);
    assert.equal(await telegram.activateSceneAccess({payment_token:narrow.payment_token,chat_id:f.chat,scene_session_id:f.scene,scene_access_sku:'tg_crd_scene'}),1);
    await assert.rejects(telegram.debitTelegramCredits(pass),/price_changed|stale_offer/);
    const upgrade=await intent(f,'video_pass',{purchase_variant:'scene_unlock_upgrade',purchase_context:'access_only',
      paid_scene_unlock_token:narrow.payment_token,quoted_crd:40,original_amount_crd:40});
    assert.equal((await telegram.debitTelegramCredits(upgrade)).balance,390);
    const second=await setup(),identity=await webIdentity(second),confirmed=await stars(second);
    assert.ok(await confirm(second,confirmed));
    const quote=await buildWebQuote(web,(_,id)=>resolveWebProductPlans(telegram,videos,id),second.user,
      {sku:'tg_crd_scene',chat_code:second.code,settlement:'external'});
    await assert.rejects(web.createOrGet(second.user,randomUUID(),randomUUID(),quote,'sbp',identity),/purchase_pending/);
    assert.equal(await spend(second),0);
  });
  await t.test('one pending clip follows its owner between scenes while another account can buy that same clip',async()=>{
    const f=await setup(),clip=await availableClip(f);
    const video={...clip,purchase_context:'access_and_video'};
    const first=await telegram.debitTelegramCredits(await intent(f,'video_unlock',video));
    await db`UPDATE public.chat_state SET is_active=false WHERE chat_id=${f.chat}`;
    const sameOwner=await sibling(f,1),otherOwner=await setup();
    for(const current of [sameOwner,otherOwner]){
      await db`UPDATE public.chat_scene_sessions dst SET entry_scene_start_hint_json=src.entry_scene_start_hint_json
        FROM public.chat_scene_sessions src WHERE dst.chat_id=${current.chat} AND dst.scene_session_id=${current.scene}
          AND src.chat_id=${f.chat} AND src.scene_session_id=${f.scene}`;
      await videos.storePanel(current.chat,444,{inline_keyboard:[]},clip.media_signature,clip.source_photo_uuid);
    }
    await assert.rejects(telegram.debitTelegramCredits(await intent(sameOwner,'video_unlock',video)),/purchase_pending/);
    assert.ok((await telegram.debitTelegramCredits(await intent(otherOwner,'video_unlock',video))).debited);
    assert.equal(await spend(f),1);assert.equal(await spend(otherOwner),1);
    assert.equal((await db`SELECT status FROM public.interaction_tokens WHERE token=${first.payment_token}`)[0]!.status,'paid');
  });
  await t.test('one debit for eight callbacks, origin preserved, wrong Telegram identity and panel rejected, Web excluded',async()=>{
    const f=await setup(),q=await intent(f);
    assert.equal(await telegram.getTelegramCreditState(f.chat,f.chat),null);
    await assert.rejects(telegram.debitTelegramCredits({...q,telegram_chat_id:f.chat}),/credit_account_conflict/);
    await assert.rejects(telegram.debitTelegramCredits({...q,target_message_id:445}),/stale_offer/);
    const payments=await Promise.all(Array.from({length:8},()=>telegram.debitTelegramCredits(q)));
    assert.equal(payments.filter(p=>p.debited).length,1);
    assert.equal(new Set(payments.map(p=>p.purchase_id)).size,1);assert.equal(await spend(f),1);
    assert.deepEqual(await telegram.getTelegramCreditState(f.chat,f.tg),{user_id:f.user,balance:230,held:false});
    const p=payments[0]!;
    const [row]=await db`SELECT p.channel,t.currency,t.payment_source,t.action_kind,t.payload_json,t.status FROM app_private.web_purchases p
      JOIN public.interaction_tokens t ON t.token=p.payment_token WHERE p.purchase_id=${p.purchase_id}`;
    assert.equal(row!.channel,'telegram');assert.equal(row!.payment_source,'credits');assert.equal(row!.currency,'CRD');
    assert.equal(row!.action_kind,row!.payload_json.action_kind);assert.equal(row!.status,'paid');
    assert.equal(row!.payload_json.target_message_id,444);
    assert.equal(await web.getById(p.purchase_id),null);await assert.rejects(web.fulfill(p.purchase_id),/purchase_not_found/);
    assert.equal(await web.claimCreation(p.purchase_id),false);
    assert.equal(await web.claimNowPaymentsAttemptCheck(p.purchase_id),undefined);
    const externalId='telegram-test-'+p.purchase_id;
    await db`UPDATE app_private.web_purchases SET external_payment_id=${externalId} WHERE purchase_id=${p.purchase_id}`;
    assert.equal(await web.getByProviderExternal('credits',externalId),null);
    assert.ok(!(await web.pendingFulfillments(100)).some(w=>w.purchase_id===p.purchase_id));
    const [events]=await db`SELECT count(*) n FROM app_private.web_events WHERE chat_id=${f.chat} AND type='operation_status' AND data->>'purchase_id'=${p.purchase_id}`;
    assert.equal(Number(events!.n),0);
    assert.ok((await telegram.pendingTelegramCreditFulfillments(100)).some(w=>w.purchase_id===p.purchase_id));
    await db`UPDATE public.interaction_tokens SET payload_json=payload_json || jsonb_build_object('telegram_delivery_until',now()+interval '2 minutes') WHERE token=${p.payment_token}`;
    assert.ok(!(await telegram.pendingTelegramCreditFulfillments(100)).some(w=>w.purchase_id===p.purchase_id));
  });
  await t.test('insufficient balance and changes to any CRD quote field roll back all purchase and token writes',async t=>{
    const {InsufficientCreditsError}=await import('../src/web/types.js');
    const {runWithRequestContext}=await import('../src/requestContext.js');
    const f=await setup(15),q=await intent(f);
    await assert.rejects(telegram.debitTelegramCredits(q),error=>error instanceof InsufficientCreditsError && error.required===70 && error.current===15);
    const logs=t.mock.method(console,'info',()=>{});
    const reasons=['credit_amount_changed','original_amount_changed','promotion_changed'];
    for(const fields of [{quoted_crd:1},{original_amount_crd:71},{promo_key_crd:'expired-promotion'}]){
      const changed=await intent(f,'scene_unlock',fields);
      await assert.rejects(runWithRequestContext({requestId:'fixture-price'},()=>telegram.debitTelegramCredits(changed)),{code:'price_changed'});
    }
    assert.deepEqual(logs.mock.calls.map(call=>JSON.parse(call.arguments[0]).reason),reasons);
    assert.equal(await spend(f),0);
    assert.equal(Number((await db`SELECT count(*) n FROM public.interaction_tokens WHERE chat_id=${f.chat} AND kind='invoice_payload'`)[0]!.n),0);
    assert.equal(Number((await db`SELECT count(*) n FROM app_private.web_purchases WHERE chat_id=${f.chat}`)[0]!.n),0);
  });
  await t.test('Web fulfillment after offer creation invalidates the old Telegram quote before debit',async t=>{
    const {runWithRequestContext}=await import('../src/requestContext.js');
    const f=await setup(),identity=await webIdentity(f),oldTelegramOffer=await intent(f,'base');
    const quote=await buildWebQuote(web,(_,id)=>resolveWebProductPlans(telegram,videos,id),f.user,
      {sku:'tg_crd_full',settlement:'credits'});
    const {purchase}=await web.createOrGet(f.user,randomUUID(),randomUUID(),quote,'credits',identity);
    assert.equal((await web.fulfill(purchase.purchase_id)).status,'fulfilled');
    const logs=t.mock.method(console,'info',()=>{});
    await assert.rejects(runWithRequestContext({requestId:'fixture-web-first'},
      ()=>telegram.debitTelegramCredits(oldTelegramOffer)),{code:'stale_offer'});
    assert.deepEqual(JSON.parse(logs.mock.calls[0]!.arguments[0]),{
      event:'telegram_credit_offer_rejected',request_id:'fixture-web-first',code:'stale_offer',reason:'full_already_active',
    });
    assert.equal(await spend(f),1);
    assert.equal((await db`SELECT count(*)::int AS count FROM app_private.web_purchases WHERE user_id=${f.user} AND channel='telegram'`)[0]!.count,0);
  });
  await t.test('a committed Scene Unlock debit survives a scene switch and enters review without granting the next scene',async()=>{
    const f=await setup(),paid=await telegram.debitTelegramCredits(await intent(f));
    const next=randomUUID();
    await db.begin(async tx=>{
      await tx`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i)
        VALUES(${f.chat},${next},'roleplay',1)`;
      await tx`UPDATE public.chat_state SET active_scene_session_id=${next} WHERE chat_id=${f.chat}`;
    });
    const [{MediaCommerceDecisionService},{TelegramCreditDelivery}]=await Promise.all([
      import('../src/application/mediaCommerceDecision.js'),import('../src/modules/commerce/telegramCreditDelivery.js')]);
    const service=new MediaCommerceDecisionService(telegram,undefined,null,videos,undefined,
      {async getTelegramCopy(){return testTelegramUxCopy;}},new TelegramCreditDelivery(runtime));
    const recovery=await service.evaluate({interaction_mode:'recover_credit_purchase',credit_purchase_id:paid.purchase_id});
    assert.equal(recovery.operation,'noop');assert.equal(recovery.reason,'scene_not_active');
    const [state]=await db`SELECT p.status,p.error_code,t.status AS token_status
      FROM app_private.web_purchases p JOIN public.interaction_tokens t ON t.token=p.payment_token
      WHERE p.purchase_id=${paid.purchase_id}`;
    assert.deepEqual(state,{status:'paid',error_code:'scene_not_active',token_status:'paid'});
    assert.equal((await db`SELECT count(*)::int AS count FROM public.chat_scene_sessions
      WHERE chat_id=${f.chat} AND scene_access_payment_token=${paid.payment_token}`)[0]!.count,0);
    assert.equal(await spend(f),1);
    assert.ok(!(await telegram.pendingTelegramCreditFulfillments()).some(x=>x.purchase_id===paid.purchase_id));
  });
  await t.test('pending Stars blocks CRD after confirmation; a late Stars payment remains paid for review',async()=>{
    const first=await setup(),early=await stars(first);assert.ok(await confirm(first,early));
    await assert.rejects(telegram.debitTelegramCredits(await intent(first)),/purchase_pending/);assert.equal(await spend(first),0);
    const second=await setup(),late=await stars(second);const paid=await telegram.debitTelegramCredits(await intent(second));
    assert.equal(await telegram.hasCompetingCreditPayment(late),true);
    assert.equal((await confirm(second,late))?.failure_reason,'duplicate_payment_requires_review');
    const [row]=await db`SELECT status,telegram_payment_charge_id FROM public.interaction_tokens WHERE token=${late}`;
    assert.equal(row!.status,'paid');assert.equal(row!.telegram_payment_charge_id,'charge-'+late);assert.equal(await spend(second),1);assert.equal(paid.balance,230);
    const third=await setup(),rejected=await stars(third);
    await telegram.debitTelegramCredits(await intent(third));
    await telegram.storePrecheckoutResult({token:rejected,pre_checkout_query_id:'fixture-precheckout',ok:false,error_message:'stale'});
    assert.equal((await db`SELECT status FROM public.interaction_tokens WHERE token=${rejected}`)[0]!.status,'failed');
    for(let i=0;i<2;i++)assert.equal((await confirm(third,rejected))?.failure_reason,'duplicate_payment_requires_review');
    assert.equal(await spend(third),1);
    assert.equal((await db`SELECT fulfilled_at FROM public.interaction_tokens WHERE token=${rejected}`)[0]!.fulfilled_at,null);
  });
  await t.test('two independently selected renewals debit independently',async()=>{
    const f=await setup(),buttons=await Promise.all([intent(f,'base'),intent(f,'base')]);const paid=await Promise.all(buttons.map(q=>telegram.debitTelegramCredits(q)));
    assert.equal(new Set(paid.map(p=>p.purchase_id)).size,2);assert.equal(await spend(f),2);
    await assert.rejects(runtime`SELECT app_private.web_activate_account_subscription(${paid[0]!.purchase_id})`,/purchase_not_found/);
    const offer=randomUUID(),star=await stars(f,offer),same=await intent(f,'base',{offer_id:offer,existing_stars_tokens:[star]});
    assert.ok(await confirm(f,star,'subscription_payment'));
    await db`UPDATE public.interaction_tokens SET status='fulfilled',fulfilled_at=now() WHERE token=${star}`;
    await assert.rejects(telegram.debitTelegramCredits(same),/purchase_pending/);
    assert.equal(await spend(f),2);
  });
  await t.test('a Telegram transport with no selected character or scene can settle and activate an account subscription',async()=>{
    const tg=randomInt(1100000000,1800000000),chat=tg+2000000000,offer=randomUUID();
    const [owner]=await db`INSERT INTO public.users(display_name) VALUES ('Telegram account subscription fixture') RETURNING user_id`;
    const user=String(owner!.user_id);
    await db`INSERT INTO public.user_identities(user_id,provider,external_id) VALUES (${user},'telegram',${String(tg)})`;
    await db`INSERT INTO public.chat_state(chat_id,source,source_user_id,user_id,terms_accepted_at)
      VALUES (${chat},'telegram',${tg},${user},now())`;
    await db`SELECT app_private.credit_append(${user},100::bigint,'registration',${'fixture:'+user},NULL,NULL,'{}')`;
    const {MediaCommerceDecisionService}=await import('../src/application/mediaCommerceDecision.js');
    const service=new MediaCommerceDecisionService(telegram,{
      async createStarsInvoice(input){return {invoice_link:'https://t.me/fixture/'+input.payload};},
    },null,videos,undefined,{async getTelegramCopy(){return testTelegramUxCopy;}});
    const issued=await service.evaluate({interaction_mode:'subscription_offer',chat_id:chat,telegram_chat_id:tg,
      idempotency_key:offer,subscription_offer_reason:'subscription_command',commerce_capabilities_version:1});
    assert.equal(issued.operation,'subscription_offer_ready');
    const credit=issued.commerce_capabilities?.products.find(product=>product.sku==='tg_crd_sub')?.credit_payment;
    assert.ok(credit);
    assert.equal(credit.amount,70);
    const button={callback_token:credit.callback_data,chat_id:chat,telegram_chat_id:tg,target_message_id:811};
    await assert.rejects(telegram.debitTelegramCredits(button),/stale_offer/);
    assert.equal(await telegram.storeSubscriptionOfferMessageId([credit.callback_data],chat,811,'credit'),1);
    const paid=await telegram.debitTelegramCredits(button);
    assert.equal(paid.balance,30);
    assert.equal(await telegram.activateSubscription({chat_id:chat,payment_token:paid.payment_token,subscription_sku:'tg_crd_sub',subscription_days:7}),1);
    const [state]=await db`SELECT c.active_scene_session_id,c.selected_character_i,c.character_i,
      (u.subscription_until>now()+interval '6 days') AS active,u.subscription_sku
      FROM public.chat_state c JOIN public.users u USING(user_id) WHERE c.chat_id=${chat}`;
    assert.deepEqual([state!.active_scene_session_id,state!.selected_character_i,state!.character_i,state!.active,state!.subscription_sku],
      [null,null,null,true,'tg_crd_sub']);
    assert.equal((await telegram.debitTelegramCredits(button)).already_paid,true);
  });
  await t.test('the Telegram consent button authorizes only its verified owner without adding Web consent or identity',async()=>{
    const f=await setup(300,false),q=await intent(f);
    await assert.rejects(telegram.debitTelegramCredits(q),/consent_required/);
    await db`UPDATE public.chat_state SET terms_accepted_at=now() WHERE chat_id=${f.chat}`;
    assert.equal((await telegram.debitTelegramCredits(q)).balance,230);
    assert.equal((await db`SELECT age_confirmed_at FROM public.users WHERE user_id=${f.user}`)[0]!.age_confirmed_at,null);
    assert.equal(Number((await db`SELECT count(*) n FROM public.user_identities WHERE user_id=${f.user} AND provider='supabase'`)[0]!.n),0);
  });
  await t.test('Scene and VideoPass use the three-day Products grant and allow a separate purchase after expiry',async()=>{
    for(const feature of ['scene_unlock','video_pass']){
      const f=await setup();
      if(feature==='video_pass'){
        const loc='fixture'+randomUUID().replaceAll('-',''),signature=loc+'_close_sitting_dress_front',photo=randomUUID(),video=randomUUID();
        await db`UPDATE public.chat_scene_sessions SET entry_scene_start_hint_json=${db.json({location:loc,pose:'sitting',clothes:'dress',partner_position:'front'})} WHERE chat_id=${f.chat} AND scene_session_id=${f.scene}`;
        await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status) VALUES(1,${photo},${signature},'media_bucket',${photo+'.jpg'},'ready')`;
        await db`INSERT INTO public.video_catalog(video_id,character_i,media_signature,source_photo_uuid,storage_path,status) VALUES(${video},1,${signature},${photo},${video+'.mp4'},'ready')`;
      }
      const snapshot=feature==='video_pass'?{purchase_variant:'standard',purchase_context:'access_only'}:{};
      const q=await intent(f,feature,snapshot),paid=await telegram.debitTelegramCredits(q);
      const activated=feature==='scene_unlock'
        ? await telegram.activateSceneAccess({payment_token:paid.payment_token,chat_id:f.chat,scene_session_id:f.scene,scene_access_sku:'tg_crd_scene'})
        : await videos.activateVideoPass(paid.payment_token,f.chat);
      assert.equal(activated,1);
      const [token]=await db`SELECT payload_json,status FROM public.interaction_tokens WHERE token=${paid.payment_token}`;
      assert.equal(token!.payload_json.duration_days,3);assert.equal(token!.status,'fulfilled');
      const [state]=await db`SELECT (grant_end>now()+interval '71 hours' AND grant_end<=now()+interval '72 hours') correct_end
        FROM (SELECT CASE WHEN ${feature}='video_pass' THEN video_pass_valid_until ELSE scene_access_valid_until END AS grant_end
          FROM app_private.scene_entitlements(${f.chat},${f.scene})) grant_time`;
      assert.equal(state!.correct_end,true);
      await assert.rejects(telegram.debitTelegramCredits(await intent(f,feature,snapshot)),/stale_offer|already_available/);
      if(feature==='scene_unlock')await db`UPDATE public.chat_scene_sessions SET scene_access_unlocked_at=now()-interval '4 days' WHERE chat_id=${f.chat} AND scene_session_id=${f.scene}`;
      else await db`UPDATE app_private.video_scene_passes SET created_at=now()-interval '4 days' WHERE payment_token=${paid.payment_token}`;
      assert.equal((await telegram.debitTelegramCredits(await intent(f,feature,snapshot))).debited,true);assert.equal(await spend(f),2);
    }
  });
  await t.test('merged membership uses both historical wallets and accepts a previously issued Telegram button',async()=>{
    const f=await setup(30),q=await intent(f),auth=randomUUID();
    const [webOwner]=await db`INSERT INTO public.users(display_name,age_confirmed_at,terms_accepted_at) VALUES('Fixture Web owner',now(),now()) RETURNING user_id`;
    const other=String(webOwner!.user_id);
    await db`INSERT INTO public.user_identities(user_id,provider,external_id) VALUES(${other},'supabase',${auth})`;
    const [registration]=await db`SELECT app_private.credit_append(
      ${other},100,'registration',${'fixture:'+other},NULL,NULL,'{}') AS entry_id`;
    const {topupQuote}=await import('../src/modules/products/creditPricing.js');
    const quote=topupQuote(100,'nowpayments',['nowpayments']);
    const {purchase}=await web.createOrGet(other,randomUUID(),'fixture-topup',quote,'nowpayments',
      {auth_user_id:auth,is_anonymous:false,auth_methods:['email'],display_name:'Fixture',locale:'en'});
    const paymentId='fixture-payment-'+purchase.purchase_id,invoiceId='fixture-invoice-'+purchase.purchase_id;
    await web.bindCheckout(purchase.purchase_id,
      {external_kind:'invoice',external_id:invoiceId,checkout_url:'https://fixture.invalid/checkout',expires_at:null});
    await web.confirmVerified(purchase.purchase_id,{provider:'nowpayments',order_id:purchase.purchase_id,attempt_id:purchase.payment_token,
      external_invoice_id:invoiceId,external_payment_id:paymentId,status:'paid',raw_status:'finished',
      price_amount:quote.amount,price_currency:quote.currency,pay_amount:'1',paid_amount:'1',pay_currency:'USDTTRC20'});
    assert.equal((await web.fulfill(purchase.purchase_id)).status,'fulfilled');
    const canonicalOwner=await runtime.begin(async tx=>{
      await tx`SELECT set_config('app_private.merge_base_order','{}',true)`;
      const [merged]=await tx`SELECT app_private.web_bootstrap_identity(${auth},'Merged fixture',${String(f.tg)}) AS result`;
      assert.equal(merged!.result.status,'linked');
      return String(merged!.result.user_id);
    });
    const [duplicate]=await db`SELECT amount::integer AS amount FROM app_private.credit_ledger
      WHERE reason='reversal' AND original_entry_id=${registration!.entry_id}`;
    assert.equal(duplicate?.amount,-100);
    assert.deepEqual(await telegram.getTelegramCreditState(f.chat,f.tg),{user_id:canonicalOwner,balance:130,held:false});
    const paid=await telegram.debitTelegramCredits(q);assert.equal(paid.balance,60);
    const [ledger]=await db`SELECT count(*) n FROM app_private.credit_ledger WHERE purchase_id=${paid.purchase_id} AND reason='spend'`;assert.equal(Number(ledger!.n),1);
  });
  await t.test('the original private Telegram video and its issued navigation confirm an uncertain credit delivery once',async()=>{
    const [{MediaCommerceDecisionService},{TelegramCreditDelivery}]=await Promise.all([
      import('../src/application/mediaCommerceDecision.js'),import('../src/modules/commerce/telegramCreditDelivery.js')]);
    const receipts=new TelegramCreditDelivery(runtime);
    const service=new MediaCommerceDecisionService(telegram,{async createStarsInvoice(){throw Error('Unexpected external purchase');}},
      null,videos,async()=>'https://fixture.invalid/video',{async getTelegramCopy(){return testTelegramUxCopy;}},receipts);
    const f=await setup(),panel=444,photo=randomUUID(),video=randomUUID(),loc='fixture'+randomUUID().replaceAll('-','');
    const signature=loc+'_close_sitting_dress_front';
    await db`UPDATE public.chat_scene_sessions SET entry_scene_start_hint_json=${db.json({location:loc,pose:'sitting',clothes:'dress',partner_position:'front'})} WHERE chat_id=${f.chat} AND scene_session_id=${f.scene}`;
    await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status) VALUES(1,${photo},${signature},'media_bucket',${photo+'.jpg'},'ready')`;
    await db`INSERT INTO public.video_catalog(video_id,character_i,media_signature,source_photo_uuid,storage_path,status) VALUES(${video},1,${signature},${photo},${video+'.mp4'},'ready')`;
    await videos.storePanel(f.chat,panel,{inline_keyboard:[]},signature,photo);
    const q=await intent(f,'video_unlock',{purchase_context:'access_and_video',requested_photo_uuid:photo,current_uuid:photo,source_photo_uuid:photo,media_signature:signature,video_id:video});
    const paid=await telegram.debitTelegramCredits(q),original=await receipts.claim(paid);assert.ok(original);
    const prepared=await videos.prepareDelivery({request_key:paid.payment_token,chat_id:f.chat,scene_session_id:f.scene,video_id:video,
      photo_message_id:panel,telegram_chat_id:f.tg,source:'telegram',requested_photo_uuid:photo,media_signature:signature,payment_token:paid.payment_token});
    assert.ok(prepared?.delivery_id);
    await receipts.remember(paid,original.lease,{operation:'video_delivery_required',delivery_id:prepared.delivery_id} as never);
    await db`UPDATE app_private.video_deliveries SET eligible_at=now()-interval '1 second' WHERE delivery_id=${prepared.delivery_id}`;
    const claim=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:prepared.delivery_id});
    assert.equal(claim.operation,'video_delivery_claimed');assert.ok(claim.claim_token);const nav=claim.panel_navigation_row;assert.ok(nav);
    const center=nav[1]!.callback_data;assert.ok(center);
    assert.equal((await videos.failDelivery(prepared.delivery_id,claim.claim_token,'lost Telegram response',false))?.status,'uncertain');
    assert.equal(await videos.claimDelivery(prepared.delivery_id,randomUUID()),null);
    const callback=(overrides:Record<string,unknown>={},sender=f.tg,data=center)=>
      service.evaluate({event_type:'callback_query.received',chat_id:f.chat,telegram_chat_id:f.tg,source_user_id:sender,
        inbound_message_id:panel,callback_data:data,raw_update:{callback_query:{id:'testing-video',from:{id:sender},data,
          message:{message_id:panel,chat:{id:f.tg,type:'private'},video:{file_id:'fixture_file'},reply_markup:{inline_keyboard:[nav]},...overrides}}}});
    for(const rejected of [()=>callback({message_id:panel+1}),()=>callback({},f.tg+1),()=>callback({video:null}),
      ()=>callback({reply_markup:{inline_keyboard:[]}}),()=>callback({chat:{type:'private',id:f.tg+1}})]) {
      assert.equal((await rejected()).operation,'noop');
      assert.equal((await videos.getDelivery(prepared.delivery_id))?.status,'uncertain');
    }
    assert.equal(await videos.confirmVisibleCreditVideo(f.chat,f.tg,panel,center,q.callback_token),null);
    assert.equal((await callback()).operation,'video_panel_media_ready');
    const [final]=await db`SELECT p.status AS purchase,t.status AS token,d.status AS delivery,d.attempts,d.telegram_message_id
      FROM app_private.web_purchases p JOIN public.interaction_tokens t ON p.payment_token=t.token
      JOIN app_private.video_deliveries d ON d.payment_token=t.token WHERE p.purchase_id=${paid.purchase_id}`;
    assert.deepEqual({...final,telegram_message_id:Number(final!.telegram_message_id)},
      {purchase:'fulfilled',token:'fulfilled',delivery:'delivered',attempts:1,telegram_message_id:panel});
    assert.equal((await callback()).operation,'video_panel_media_ready');assert.equal(await spend(f),1);
  });
  await t.test('any overlapping Stars/CRD confirmation records one entitlement or flags the second payment for review',async()=>{
    const f=await setup(),q=await intent(f),invoice=await stars(f);
    const [credit,external]=await Promise.allSettled([telegram.debitTelegramCredits(q),confirm(f,invoice)]);
    assert.equal(external.status,'fulfilled');
    if(external.status==='fulfilled'){
      assert.ok(external.value);
      if(credit.status==='fulfilled')assert.equal(external.value.failure_reason,'duplicate_payment_requires_review');
      else {assert.equal(credit.reason.code,'purchase_pending');assert.equal(external.value.failure_reason,undefined);}
    }
    assert.equal(await spend(f),credit.status==='fulfilled'?1:0);
  });
  await t.test('recovery preserves one purchase, one delivery lease and its frozen panel across a lost response',async()=>{
    const {TelegramCreditDelivery}=await import('../src/modules/commerce/telegramCreditDelivery.js');
    const delivery=new TelegramCreditDelivery(runtime),f=await setup(),q=await intent(f);
    const paid=await telegram.debitTelegramCredits(q);
    const ref=await delivery.lookup(paid.purchase_id);assert.ok(ref);assert.equal(ref.target_message_id,q.target_message_id);
    const claims=await Promise.all([delivery.claim(ref),delivery.claim(ref)]);
    const leases=claims.filter(c=>c!=null);assert.equal(leases.length,1);const lease=leases[0]!.lease;
    const projection={ui_action:'edit_panel',target_message_id:q.target_message_id};
    await delivery.remember(ref,lease,{...projection,callback_query_id:'first-click'} as never);
    assert.equal(await delivery.acknowledge(ref.purchase_id,ref.payment_token,f.chat,lease),false);
    await db`UPDATE public.interaction_tokens SET payload_json=payload_json || jsonb_build_object('telegram_delivery_until',now()-interval '1 minute') WHERE token=${ref.payment_token}`;
    const resumed=await delivery.claim(ref);assert.ok(resumed);assert.notEqual(resumed.lease,lease);assert.deepEqual(resumed.projection,projection);
    await db`UPDATE public.interaction_tokens SET status='fulfilled' WHERE token=${ref.payment_token}`;
    assert.equal(await delivery.acknowledge(ref.purchase_id,ref.payment_token,f.chat,lease),false);
    assert.equal(await delivery.acknowledge(ref.purchase_id,ref.payment_token,f.chat,resumed.lease),true);
    assert.equal(await delivery.claim(ref),null);assert.equal(await delivery.lookup(paid.purchase_id),null);
    assert.equal((await telegram.debitTelegramCredits(q)).already_paid,true);assert.equal(await spend(f),1);
  });
  await t.test('concurrent Telegram and Web requests for the same right only debit once',async()=>{
    const f=await setup(),q=await intent(f),auth=randomUUID();
    await db`INSERT INTO public.user_identities(user_id,provider,external_id) VALUES(${f.user},'supabase',${auth})`;
    const quote=await buildWebQuote(web,(_,id)=>resolveWebProductPlans(telegram,videos,id),f.user,{chat_code:f.code,sku:'tg_crd_scene',settlement:'credits'});
    const webIntent=()=>web.createOrGet(f.user,randomUUID(),randomUUID(),quote,'credits',{auth_user_id:auth,is_anonymous:false,auth_methods:['email'],display_name:'Fixture',locale:'en'});
    const result=await Promise.allSettled([telegram.debitTelegramCredits(q),webIntent()]);
    assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
    assert.ok(result.some(r=>r.status==='rejected' && r.reason?.code==='purchase_pending'));assert.equal(await spend(f),1);
  });
});

test('CRD-only subscription finalize binds the issued offer to its sent Telegram message without an invoice',async()=>{
  const url=process.env.TEST_DATABASE_URL;
  assert.ok(url && ['127.0.0.1','localhost'].includes(new URL(url).hostname) && new URL(url).pathname.endsWith('_test'));
  installTestEnv();
  const plan={amount_xtr:10,amount_crd:70,title:'Test',description:'Test',label:'Buy',button_text:'Buy'};
  setMediaPlanFixture('subscriptions',[{...plan,sku:'tg_crd_sub',tier:'base',days:7}],true);
  setMediaPlanFixture('photos',[{...plan,sku:'tg_crd_photo'}],true);
  setMediaPlanFixture('actions',[{...plan,sku:'tg_crd_scene',feature_key:'scene_unlock'}],true);
  process.env.DATABASE_URL=url;
  const {MediaCommerceRepository}=await import('../src/application/mediaCommerceRepository.js');
  const db=postgres(url,{max:1,prepare:false,onnotice:()=>{}});
  const rollback=new Error('rollback credit-only offer fixture');
  try{
    await assert.rejects(db.begin(async tx=>{
      const tg=randomInt(1100000000,1800000000),chat=tg+2000000000;
      const [owner]=await tx`INSERT INTO public.users(display_name) VALUES ('Scope test checkout') RETURNING user_id`;
      await tx`INSERT INTO public.chat_state(chat_id,source,source_user_id,user_id) VALUES (${chat},'telegram',${tg},${owner!.user_id})`;
      const token='btn_'+randomUUID().replaceAll('-',''),offer=randomUUID();
      const fields={user_id:owner!.user_id,telegram_chat_id:tg,surface:'subscription',subscription_tier:'full',offer_id:offer,target_message_id:null};
      await tx`INSERT INTO public.interaction_tokens(token,chat_id,kind,action_kind,status,payload_json)
        VALUES (${token},${chat},'button_callback','commerce_credit_pay','active',${tx.json(fields)})`;
      await tx`SET LOCAL ROLE service_role`;
      const repo=new MediaCommerceRepository(tx as unknown as typeof db);
      assert.equal(await repo.storeSubscriptionOfferMessageId([token],chat+1,811,'credit'),0);
      assert.equal(await repo.storeSubscriptionOfferMessageId([token,'btn_'+randomUUID().replaceAll('-','')],chat,811,'credit'),0);
      assert.equal(await repo.storeSubscriptionOfferMessageId([token],chat,811,'credit'),1);
      assert.equal(await repo.storeSubscriptionOfferMessageId([token],chat,811,'credit'),1);
      assert.equal(await repo.storeSubscriptionOfferMessageId([token],chat,812,'credit'),0);
      const [row]=await tx`SELECT active_subscription_offer_id AS offer,active_subscription_offer_message_id AS message
        FROM public.chat_state WHERE chat_id=${chat}`;
      assert.deepEqual([row!.offer,Number(row!.message)],[offer,811]);
      const [invoices]=await tx`SELECT count(*) AS total FROM public.interaction_tokens WHERE chat_id=${chat} AND kind='invoice_payload'`;
      assert.equal(Number(invoices!.total),0);
      throw rollback;
    }), e=>e===rollback);
  }finally{await db.end();}
});
