import {setMediaPlanFixture} from './support/commerceConfig.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import postgres from 'postgres';
import {installTestEnv,testTelegramUxCopy} from './testEnv.js';

test('Telegram video uses actual PostgreSQL payment snapshots and claim protocol',async t=>{
  const url=process.env.TEST_DATABASE_URL;if(!url)throw Error('TEST_DATABASE_URL required');
  const location=new URL(url);assert.ok(['localhost','127.0.0.1'].includes(location.hostname)&&location.pathname.includes('test'));
  process.env.NODE_ENV='test';process.env.DATABASE_URL=url;installTestEnv();process.env.MEDIA_VIDEO_ENABLED='true';process.env.SBP_ENABLED='false';
  const plan={amount_xtr:100,amount_rub:500,title:'Synthetic',description:'Neutral fixture',label:'Video',button_text:'Buy'};
  setMediaPlanFixture('subscriptions',[{...plan,sku:'tg_base',days:14},{...plan,sku:'tg_full',tier:'full',days:30,amount_xtr:300,amount_rub:1500}]);
  setMediaPlanFixture('photos',[{...plan,sku:'tg_photo'}]);
  setMediaPlanFixture('actions',[{...plan,sku:'tg_scene',feature_key:'scene_unlock'},{...plan,sku:'tg_video',feature_key:'video_unlock'},{...plan,sku:'tg_pass',feature_key:'video_pass',scene_unlock_upgrade:{amount_xtr:79,amount_rub:333,discount_percent:50}}]);
  const [{MediaCommerceDecisionService},{MediaCommerceRepository},{VideoCommerceRepository},{WebRepository}]=await Promise.all([
    import('../src/application/mediaCommerceDecision.js'),import('../src/application/mediaCommerceRepository.js'),import('../src/modules/media/videoRepository.js'),import('../src/modules/chats/webRepository.js')]);
  const db=postgres(url,{max:5,prepare:false,onnotice:()=>{}});t.after(()=>db.end());
  const accounts=new WebRepository(db),videos=new VideoCommerceRepository(db),repo=new MediaCommerceRepository(db);
  let signed=0;
  const service=new MediaCommerceDecisionService(repo,{async createStarsInvoice(input){return {invoice_link:`https://example.invalid/pay/${encodeURIComponent(input.payload)}`};}},{async createPayment(input){return {external_payment_id:'fixture-'+input.token,checkout_url:'https://provider.invalid/pay/'+input.token,provider_expires_at:null};}},videos,
    async()=>{signed++;return 'https://example.invalid/signed';},{async getTelegramCopy(){return testTelegramUxCopy;}});
  const fixture=async(firstReceipt=false)=>{
    const userId=(await accounts.bootstrap({auth_user_id:randomUUID(),is_anonymous:false,display_name:'Telegram video test',locale:'en'})).user_id;
    await accounts.updateMe(userId,{language:'en'});
    await accounts.confirmAge(userId);await accounts.acceptTerms(userId);
    const created=await accounts.createChat(userId,1,'roleplay',randomUUID());
    const [c]=await db`SELECT chat_id FROM public.chat_state WHERE chat_code=${created.chat.chat_code}`;
    const chatId=Number(c!.chat_id),scene='tg-video-'+randomUUID(),loc='fixture'+randomUUID().replaceAll('-',''),signature=loc+'_close_sitting_dress_front',video=randomUUID(),panel=123,telegram=777000;
    await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${chatId},${scene},'roleplay',1)`;
    await db`UPDATE public.chat_state SET active_scene_session_id=${scene},current_turn_no=0,scene_turn_no=0 WHERE chat_id=${chatId}`;
    await db`UPDATE public.chat_scene_sessions SET entry_scene_start_hint_json=${db.json({location:loc,pose:'sitting',clothes:'dress',partner_position:'front'})} WHERE chat_id=${chatId} AND scene_session_id=${scene}`;
    const photo=randomUUID();
    await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status) VALUES(1,${photo},${signature},'media_bucket',${photo+'.jpg'},'ready')`;
    await db`INSERT INTO public.video_catalog(video_id,character_i,media_signature,source_photo_uuid,storage_path,status) VALUES(${video},1,${signature},${photo},${video+'.mp4'},'ready')`;
    if(!firstReceipt)await videos.storePanel(chatId,panel,{inline_keyboard:[]},signature,photo);
    const initial=await service.evaluate({interaction_mode:'video_context',chat_id:chatId,telegram_chat_id:telegram,scene_session_id:scene,media_signature:signature,panel_message_id:panel,current_uuid:photo});
    if(firstReceipt)assert.equal(initial.video?.available,false);
    else assert.ok(initial.video?.animate_callback_data,'Null character_i resolves canonical chat character');
    const markup={inline_keyboard:[[{text:'Next',callback_data:'legacy-next'}],[{text:'Video',callback_data:initial.video.animate_callback_data}]]};
    if(!firstReceipt)await videos.storePanel(chatId,panel,markup,signature,photo);
    return {userId,chatId,scene,signature,video,panel,telegram,photo,initial,markup};
  };
  const callback=async(f:Awaited<ReturnType<typeof fixture>>)=>service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,
    callback_data:f.initial.video!.animate_callback_data!,inbound_message_id:f.panel,raw_update:{callback_query:{message:{reply_markup:f.markup}}}});
  const pay=async(chatId:number,token:string)=>{
    const loaded=await repo.loadInvoiceToken(token,chatId);assert.ok(loaded);
    return service.evaluate({event_type:'payment.success.received',chat_id:chatId,invoice_payload:token,payment_currency:'XTR',payment_total_amount:loaded.amount!,telegram_payment_charge_id:'fixture-charge-'+token,provider_payment_charge_id:'fixture-provider-'+token});
  };
  await t.test('Base invoice creation waits for a concurrent Full activation and rechecks before writing',async()=>{
    const f=await fixture();
    let offer!: ReturnType<typeof service.evaluate>;
    await db.begin(async tx=>{
      const [connection]=await tx`SELECT pg_backend_pid() AS pid`;
      await tx`UPDATE public.users SET subscription_sku='tg_full',subscription_until=now()+interval '30 days',
        subscription_tier='full',subscription_tier_sku='tg_full' WHERE user_id=${f.userId}`;
      offer=service.evaluate({interaction_mode:'subscription_offer',chat_id:f.chatId,scene_session_id:f.scene,
        subscription_offer_reason:'subscription_command',idempotency_key:'base-race-'+randomUUID()});
      // Plain quote reads still see Base as purchasable while this Full update is uncommitted.
      const deadline=Date.now()+5000;
      let waiting=false;
      while(!waiting && Date.now()<deadline){
        const [result]=await db`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE ${connection!.pid}::integer = ANY(pg_blocking_pids(pid)) AND query LIKE '%FOR SHARE%') AS waiting`;
        waiting=result!.waiting===true;
        if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.ok(waiting,'invoice persistence waited for the account lock');
    });
    assert.ok(!(await offer).subscription_offer_items?.some(item=>item.sku==='tg_base'));
    const [count]=await db`SELECT count(*)::int AS n FROM public.interaction_tokens
      WHERE chat_id=${f.chatId} AND sku='tg_base' AND kind='invoice_payload'`;
    assert.equal(count!.n,0);
  });
  await t.test('a stopped worker retains a confirmed Base conflict and the original charge across Full expiry',async()=>{
    const f=await fixture();
    const menu=await service.evaluate({interaction_mode:'subscription_offer',chat_id:f.chatId,scene_session_id:f.scene,
      subscription_offer_reason:'subscription_command',idempotency_key:'claim-before-crash-'+randomUUID()});
    await service.evaluate({interaction_mode:'finalize_subscription_offer',chat_id:f.chatId,offer_message_id:f.panel,
      subscription_invoice_tokens:menu.subscription_invoice_tokens});
    const option=menu.subscription_offer_items?.find(item=>item.sku==='tg_base')?.payment_options.find(item=>item.source==='stars');
    assert.ok(option);
    const legacyPayload='legacy-'+randomUUID();
    await db`UPDATE public.interaction_tokens SET telegram_invoice_payload=${legacyPayload},payload_json=payload_json-'subscription_tier'
      WHERE token=${option.token}`;
    const precheckout=await service.evaluate({event_type:'payment.pre_checkout.received',chat_id:f.chatId,invoice_payload:legacyPayload,
      pre_checkout_query_id:'legacy-check',payment_currency:'XTR',payment_total_amount:option.amount});
    assert.equal(precheckout.precheckout_ok,true);
    await db`UPDATE public.users SET subscription_sku='tg_full',subscription_until=now()+interval '30 days',
      subscription_tier='full',subscription_tier_sku='tg_full' WHERE user_id=${f.userId}`;
    const claim={token:option.token,chat_id:f.chatId,expected_kind:'invoice_payload',expected_action_kind:'subscription_payment',
      payment_source:'stars' as const,telegram_payment_charge_id:'original-'+randomUUID(),payment_currency:'XTR',payment_total_amount:option.amount};
    assert.equal(await repo.markInvoicePaid({...claim,payment_total_amount:option.amount+1}),null);
    assert.equal((await repo.loadInvoiceToken(option.token,f.chatId))?.status,'invoice_sent');
    assert.equal((await repo.markInvoicePaid(claim))?.status,'paid');
    assert.equal((await repo.loadInvoiceToken(option.token,f.chatId))?.failure_reason,'paid_subscription_requires_review');
    // No fulfillment call took place before this restart.
    await db`UPDATE public.users SET subscription_until=now()-interval '1 day' WHERE user_id=${f.userId}`;
    assert.equal(await repo.markInvoicePaid({...claim,telegram_payment_charge_id:'other-'+randomUUID()}),null);
    assert.equal((await pay(f.chatId,legacyPayload)).reason,'paid_subscription_requires_review');
    const [stored]=await db`SELECT status,telegram_payment_charge_id,fulfilled_at FROM public.interaction_tokens WHERE token=${option.token}`;
    assert.deepEqual({...stored},{status:'paid',telegram_payment_charge_id:claim.telegram_payment_charge_id,fulfilled_at:null});
  });
  await t.test('a bound SBP Base checkout closes during Full and its later provider confirmation remains paid for review',async(st)=>{
    const {config}=await import('../src/config.js');
    const sbp=config.SBP_ENABLED,publicUrl=config.GATEWAY_PUBLIC_URL;
    config.SBP_ENABLED=true;config.GATEWAY_PUBLIC_URL='https://merchant.invalid';
    st.after(()=>{config.SBP_ENABLED=sbp;config.GATEWAY_PUBLIC_URL=publicUrl;});
    const f=await fixture();
    const menu=await service.evaluate({interaction_mode:'subscription_offer',chat_id:f.chatId,scene_session_id:f.scene,
      subscription_offer_reason:'subscription_command',idempotency_key:'sbp-base-'+randomUUID()});
    await service.evaluate({interaction_mode:'finalize_subscription_offer',chat_id:f.chatId,offer_message_id:f.panel,
      subscription_invoice_tokens:menu.subscription_invoice_tokens});
    const stars=menu.subscription_offer_items?.find(item=>item.sku==='tg_base')?.payment_options.find(item=>item.source==='stars');
    assert.ok(stars);const original=await repo.loadInvoiceToken(stars.token,f.chatId);
    assert.ok(original?.payload_json);
    const option={...stars,token:'legacy-sbp-'+randomUUID(),amount:199},link='https://provider.invalid/pay/'+option.token;
    await repo.upsertInvoiceTokens([{token:option.token,kind:'invoice_payload',chat_id:f.chatId,scene_session_id:null,turn_no:null,scene_turn_no:null,
      action_kind:'subscription_payment',sku:'tg_base',payload_json:original.payload_json,payment_source:'sbp',amount:option.amount,
      currency:'RUB',amount_xtr:null,telegram_invoice_payload:null,checkout_url:link,external_payment_id:'fixture-'+option.token,expires_at:null,
      invoice_title:option.title,invoice_description:option.description,invoice_label:option.label,invoice_button_text:option.button_text}]);
    assert.equal(await service.resolveSbpCheckout(option.token),link);
    const before=await repo.loadInvoiceToken(option.token,f.chatId);
    assert.ok(before?.external_payment_id);
    await db`UPDATE public.users SET subscription_sku='tg_full',subscription_until=now()+interval '30 days',
      subscription_tier='full',subscription_tier_sku='tg_full' WHERE user_id=${f.userId}`;
    await assert.rejects(service.resolveSbpCheckout(option.token),{code:'sbp_invoice_not_payable'});
    const confirm=(externalId:string)=>service.evaluate({event_type:'payment.confirmed.received',external_payment_id:externalId,
      payment_source:'sbp',payment_currency:'RUB',provider_payment_amount:option.amount});
    assert.equal((await confirm('unknown-'+randomUUID())).reason,'payment_not_found');
    assert.equal((await repo.loadInvoiceToken(option.token,f.chatId))?.status,'invoice_sent');
    const received=await confirm(before.external_payment_id);
    assert.equal(received.reason,'paid_subscription_requires_review');
    assert.equal(received.payment_token,option.token);
    const retry={token:option.token,kind:'invoice_payload',chat_id:f.chatId,scene_session_id:null,turn_no:null,scene_turn_no:null,
      action_kind:'subscription_payment',sku:'tg_base',payload_json:before.payload_json!,payment_source:'sbp' as const,amount:option.amount,
      currency:'RUB' as const,amount_xtr:null,telegram_invoice_payload:null,checkout_url:null,expires_at:null,
      invoice_title:option.title,invoice_description:option.description,invoice_label:option.label,invoice_button_text:option.button_text};
    const [stored]=await repo.upsertInvoiceTokens([retry,{...retry,token:option.token+'-retry'}]);
    assert.equal(stored?.token,option.token);
    assert.equal(stored.stored,false);
    assert.equal(stored.status,'paid');
    assert.equal(stored.external_payment_id,before.external_payment_id);
    assert.equal((await repo.loadInvoiceToken(option.token+'-retry',f.chatId))?.found,false);
    await db`UPDATE public.users SET subscription_until=now()-interval '1 day' WHERE user_id=${f.userId}`;
    assert.equal((await confirm(before.external_payment_id)).reason,'paid_subscription_requires_review');
    const receipt=await repo.loadInvoiceToken(option.token,f.chatId);
    assert.equal(receipt?.status,'paid');
    assert.equal(receipt?.external_payment_id,before.external_payment_id);
    assert.equal(receipt?.failure_reason,'paid_subscription_requires_review');
  });
  await t.test('old Base invoices respect Full before Stars payment and retain a late payment for review',async()=>{
    const {config}=await import('../src/config.js');
    for(const alreadyApproved of [false,true]){
      const f=await fixture();
      const menu=await service.evaluate({interaction_mode:'subscription_offer',chat_id:f.chatId,telegram_chat_id:f.telegram,
        scene_session_id:f.scene,subscription_offer_reason:'subscription_command',idempotency_key:'base-before-full-'+randomUUID()});
      await service.evaluate({interaction_mode:'finalize_subscription_offer',chat_id:f.chatId,offer_message_id:f.panel,
        subscription_invoice_tokens:menu.subscription_invoice_tokens});
      const option=menu.subscription_offer_items?.find(item=>item.sku==='tg_base')?.payment_options.find(item=>item.source==='stars');
      assert.ok(option);
      const precheckout=()=>service.evaluate({event_type:'payment.pre_checkout.received',chat_id:f.chatId,invoice_payload:option.token,
        pre_checkout_query_id:'pre-'+randomUUID(),payment_currency:'XTR',payment_total_amount:option.amount});
      if(alreadyApproved)assert.equal((await precheckout()).precheckout_ok,true);
      const [full]=await db`UPDATE public.users SET subscription_sku='tg_full',subscription_until=now()+interval '30 days',
        subscription_tier='full',subscription_tier_sku='tg_full' WHERE user_id=${f.userId} RETURNING subscription_until::text`;
      const enabled=config.MEDIA_VIDEO_ENABLED;
      config.MEDIA_VIDEO_ENABLED=false;
      try{
        if(!alreadyApproved){
          const cta=menu.commerce_ui?.products.find(item=>item.sku==='tg_base')?.callback_data;
          assert.ok(cta);
          const selected=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,
            inbound_message_id:f.panel,callback_data:cta});
          assert.equal(selected.reason,'commerce_screen_stale');
          assert.equal(selected.commerce_ui?.payment_options,undefined);
          const rejected=await precheckout();
          assert.equal(rejected.precheckout_ok,false);
          assert.equal(rejected.reason,'subscription_offer_not_active');
          const baseInvoiceCount=async()=>Number((await db`SELECT count(*) FROM public.interaction_tokens
            WHERE chat_id=${f.chatId} AND kind='invoice_payload' AND sku='tg_base'`)[0]!.count);
          const before=await baseInvoiceCount();
          const fresh=await service.evaluate({interaction_mode:'subscription_offer',chat_id:f.chatId,
            scene_session_id:f.scene,subscription_offer_reason:'subscription_command',idempotency_key:'after-full-'+randomUUID()});
          assert.ok(!fresh.subscription_offer_items?.some(item=>item.sku==='tg_base'));
          assert.equal(await baseInvoiceCount(),before);
          continue;
        }
        const result=await pay(f.chatId,option.token);
        assert.equal(result.operation,'video_payment_review_required',result.reason??undefined);
        assert.equal(result.reason,'paid_subscription_requires_review');
        assert.equal(result.payment_token,option.token);
        const [account]=await db`SELECT subscription_sku,subscription_tier,subscription_until::text FROM public.users WHERE user_id=${f.userId}`;
        assert.deepEqual({...account},{subscription_sku:'tg_full',subscription_tier:'full',subscription_until:full!.subscription_until});
        await db`UPDATE public.users SET subscription_until=now()-interval '1 day' WHERE user_id=${f.userId}`;
        const repeated=await pay(f.chatId,option.token);
        assert.equal(repeated.reason,'paid_subscription_requires_review');
        const [invoice]=await db`SELECT status,failure_reason,paid_at IS NOT NULL AS paid,fulfilled_at FROM public.interaction_tokens WHERE token=${option.token}`;
        assert.deepEqual({...invoice},{status:'paid',failure_reason:'paid_subscription_requires_review',paid:true,fulfilled_at:null});
        const [expired]=await db`SELECT subscription_sku,subscription_until<now() AS expired FROM public.users WHERE user_id=${f.userId}`;
        assert.deepEqual({...expired},{subscription_sku:'tg_full',expired:true});
      }finally{config.MEDIA_VIDEO_ENABLED=enabled;}
    }
  });
  await t.test('paid unlock freezes original scene/video/panel and duplicate confirmation produces one delivery',async()=>{
    const f=await fixture();const options=await callback(f);assert.equal(options.operation,'video_ui_ready');
    const selected=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,inbound_message_id:f.panel,
      callback_data:options.commerce_ui!.products.find(p=>p.feature_key==='video_unlock')!.callback_data});
    const token=selected.commerce_ui!.payment_options![0]!.token;
    const [snapshot]=await db`SELECT payload_json FROM public.interaction_tokens WHERE token=${token}`;
    assert.equal(snapshot!.payload_json.video_id,f.video);assert.equal(snapshot!.payload_json.character_i,1);
    const next='tg-video-'+randomUUID();await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${f.chatId},${next},'roleplay',1)`;
    await db`UPDATE public.chat_state SET active_scene_session_id=${next} WHERE chat_id=${f.chatId}`;
    const first=await pay(f.chatId,token);assert.equal(first.operation,'video_delivery_required');
    const again=await pay(f.chatId,token);assert.equal(again.delivery_id,first.delivery_id);assert.equal(first.target_message_id,f.panel);
    const [count]=await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE payment_token=${token}`;assert.equal(count!.n,1);
    assert.equal((await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:first.delivery_id})).operation,'noop');assert.equal(signed,0);
    await db`UPDATE app_private.video_deliveries SET eligible_at=clock_timestamp()-interval '1 second' WHERE delivery_id=${first.delivery_id!}`;
    const claims=await Promise.all([service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:first.delivery_id}),service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:first.delivery_id})]);
    assert.equal(claims.filter(row=>row.operation==='video_delivery_claimed').length,1);assert.equal(signed,1);
    const claim=claims.find(row=>row.claim_token)!;
    await service.evaluate({interaction_mode:'finalize_video_delivery',delivery_id:first.delivery_id,claim_token:claim.claim_token,delivery_success:false,retryable:true,delivery_error:'telegram_explicit_rejection'});
    const retry=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:first.delivery_id});assert.equal(retry.operation,'video_delivery_claimed');
    const latest={inline_keyboard:[[{text:'Latest',callback_data:'latest-next'}],[{text:'Video',callback_data:f.initial.video!.animate_callback_data}]]};
    await videos.storePanel(f.chatId,f.panel,latest,'new-signature',randomUUID());
    const done=await service.evaluate({interaction_mode:'finalize_video_delivery',delivery_id:first.delivery_id,claim_token:retry.claim_token,delivery_success:true,sent_message_id:f.panel});
    assert.equal(done.delivered,true);assert.deepEqual(done.reply_markup,{inline_keyboard:[latest.inline_keyboard[0]]},'unrelated navigation survives while the obsolete video action is retired');assert.ok(done.video_control_tokens?.includes(f.initial.video!.animate_callback_data!));
    const viewToken=done.video_panel_video_callback_data!;
    assert.ok(viewToken);
    const payOffer=f.initial.video!.chat_offer_callback_data!;
    await db`UPDATE public.interaction_tokens SET created_at=now()-interval '10 days',expires_at=CASE
      WHEN token=${payOffer} THEN now()-interval '3 days' ELSE expires_at END WHERE token IN (${viewToken},${payOffer})`;
    const [navigation]=await db`SELECT expires_at FROM public.interaction_tokens WHERE token=${viewToken}`;
    assert.equal(navigation!.expires_at,null);
    const view=(button:string,sender=f.telegram)=>service.evaluate({interaction_mode:'callback',event_type:'callback_query.received',
      chat_id:f.chatId,telegram_chat_id:sender,inbound_message_id:f.panel,callback_data:button,
      raw_update:{callback_query:{from:{id:sender},message:{message_id:f.panel,chat:{id:sender}}}}});
    assert.equal((await view(viewToken)).operation,'video_panel_media_ready');
    assert.equal((await view(viewToken,f.telegram+1)).operation,'noop');
    assert.equal((await view(payOffer)).operation,'noop');
    assert.equal((await pay(f.chatId,token)).reason,'payment_already_fulfilled');
  });
  await t.test('a visible Telegram video keeps the existing uncertain Stars delivery policy',async()=>{
    const f=await fixture(),menu=await callback(f);
    const selected=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,
      inbound_message_id:f.panel,callback_data:menu.commerce_ui!.products.find(p=>p.feature_key==='video_unlock')!.callback_data});
    const invoice=selected.commerce_ui!.payment_options![0]!.token;
    const paid=await pay(f.chatId,invoice);assert.ok(paid.delivery_id);
    await db`UPDATE app_private.video_deliveries SET eligible_at=clock_timestamp()-interval '1 second' WHERE delivery_id=${paid.delivery_id}`;
    const claim=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:paid.delivery_id});
    assert.ok(claim.claim_token);const nav=claim.panel_navigation_row;assert.ok(nav);
    assert.equal((await videos.failDelivery(paid.delivery_id,claim.claim_token,'Telegram response lost',false))?.status,'uncertain');
    const data=nav[1]!.callback_data;
    const response=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,
      source_user_id:f.telegram,inbound_message_id:f.panel,callback_data:data,raw_update:{callback_query:{id:'observed-stars',
        from:{id:f.telegram},data,message:{message_id:f.panel,chat:{id:f.telegram,type:'private'},video:{file_id:'fixture-file'},
          reply_markup:{inline_keyboard:[nav]}}}}});
    assert.equal(response.operation,'noop');assert.equal((await videos.getDelivery(paid.delivery_id))?.status,'uncertain');
  });
  await t.test('first photo receipt makes one-video and pass actions available on the original Scene Unlock panel',async()=>{
    const f=await fixture(true);
    const menu=await service.evaluate({interaction_mode:'subscription_offer',idempotency_key:'receipt-menu-'+randomUUID(),chat_id:f.chatId,
      scene_session_id:f.scene,subscription_offer_reason:'subscription_command'});
    const scene=menu.token_rows!.find(row=>row.action_kind==='free_scene_unlock')!.token;
    const markup={inline_keyboard:[[{text:'Scene Unlock',callback_data:scene}]]};
    const input={interaction_mode:'finalize_photo_event' as const,chat_id:f.chatId,telegram_chat_id:f.telegram,scene_session_id:f.scene,
      turn_no:0,scene_turn_no:0,panel_message_id:f.panel,selected_uuid:f.photo,current_uuid:f.photo,media_signature:f.signature,
      access_mode:'free',log_event_type:'media.photo.unlocked.free',action_kind:'photo_request',current_reply_markup:markup};
    const ready=await service.evaluate(input);
    assert.equal(ready.video_panel_reconcile,true);assert.equal(ready.target_message_id,f.panel);assert.deepEqual(ready.reply_markup,markup);
    assert.ok(ready.video?.chat_offer_callback_data);assert.ok(ready.video?.animate_callback_data);
    const shown={inline_keyboard:[...markup.inline_keyboard,[{text:'VideoPass',callback_data:ready.video.chat_offer_callback_data}],
      [{text:'Animate',callback_data:ready.video.animate_callback_data}]]};
    const repeated=await service.evaluate({...input,current_reply_markup:shown});
    assert.equal(repeated.video_panel_reconcile,undefined);
    const unlock=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,
      callback_data:ready.video.animate_callback_data,inbound_message_id:f.panel,raw_update:{callback_query:{message:{reply_markup:shown}}}});
    assert.equal(unlock.target_message_id,f.panel);assert.deepEqual(unlock.commerce_ui?.products.map(p=>p.feature_key),['scene_unlock','video_unlock','video_pass','base','full']);
    assert.ok(!unlock.video_control_tokens?.includes(scene));
  });
  await t.test('Telegram pass-only upgrade uses paid scene proof and preserves the original Stars quote',async()=>{
    const f=await fixture(),token='test-scene-'+randomUUID();
    await db`INSERT INTO public.interaction_tokens(token,kind,chat_id,scene_session_id,sku,action_kind,payload_json,status,payment_source,amount,currency,amount_xtr,paid_at)
      VALUES(${token},'invoice_payload',${f.chatId},${f.scene},'tg_scene','feature_payment','{"feature_key":"scene_unlock","duration_days":7}','paid','stars',100,'XTR',100,now())`;
    assert.equal(await repo.activateSceneAccess({payment_token:token,chat_id:f.chatId,scene_session_id:f.scene,scene_access_sku:'tg_scene'}),1);
    const reveal=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,
      callback_data:f.initial.video!.chat_offer_callback_data!,inbound_message_id:f.panel,raw_update:{callback_query:{message:{reply_markup:f.markup}}}});
    const payment=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,inbound_message_id:f.panel,
      callback_data:reveal.commerce_ui!.products.find(p=>p.feature_key==='video_pass')!.callback_data});
    const option=payment.commerce_ui!.payment_options![0]!;
    const [snapshot]=await db`SELECT amount,payload_json FROM public.interaction_tokens WHERE token=${option.token}`;
    assert.equal(snapshot!.amount,40);assert.equal(snapshot!.payload_json.original_amount,79);assert.equal(snapshot!.payload_json.purchase_variant,'scene_unlock_upgrade');
    assert.equal(snapshot!.payload_json.paid_scene_unlock_token,token);assert.equal(snapshot!.payload_json.user_id,f.userId);
    assert.equal(snapshot!.payload_json.video_id,null);assert.equal(snapshot!.payload_json.pass_only,true);
    const checked=await service.evaluate({event_type:'payment.pre_checkout.received',chat_id:f.chatId,invoice_payload:option.token,
      pre_checkout_query_id:'pre-upgrade',payment_currency:'XTR',payment_total_amount:option.amount});
    assert.equal(checked.precheckout_ok,true,checked.reason??undefined);
    const {config}=await import('../src/config.js');
    const pass=config.MEDIA_ACTION_PLANS_JSON.find(item=>item.feature_key==='video_pass')!;
    const previous=pass.scene_unlock_upgrade,days=config.SCENE_ACCESS_DAYS;delete pass.scene_unlock_upgrade;
    config.SCENE_ACCESS_DAYS=2;
    try{
      assert.equal((await pay(f.chatId,option.token)).operation,'video_pass_activated');
      assert.equal((await pay(f.chatId,option.token)).reason,'payment_already_fulfilled');
    }finally{pass.scene_unlock_upgrade=previous;config.SCENE_ACCESS_DAYS=days;}
    const [expiry]=await db`SELECT extract(epoch FROM (e.video_pass_valid_until-v.created_at))::int AS seconds
      FROM app_private.video_scene_passes v CROSS JOIN LATERAL app_private.scene_entitlements(v.chat_id,v.scene_session_id) e
      WHERE v.chat_id=${f.chatId} AND v.scene_session_id=${f.scene}`;
    assert.equal(expiry!.seconds,7*24*3600);
    const [scene]=await db`SELECT scene_access_payment_token FROM public.chat_scene_sessions WHERE chat_id=${f.chatId} AND scene_session_id=${f.scene}`;
    assert.equal(scene!.scene_access_payment_token,token);
    const [d]=await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE payment_token=${option.token}`;assert.equal(d!.n,0);
  });
  await t.test('Full entitlement requests do not create invoices and one panel stays consumed',async()=>{
    const f=await fixture();await db`UPDATE public.users SET subscription_sku='tg_full',subscription_until=now()+interval '30 days',subscription_tier='full',subscription_tier_sku='tg_full' WHERE user_id=${f.userId}`;
    const result=await callback(f);assert.equal(result.operation,'video_delivery_required');
    const [count]=await db`SELECT count(*)::int AS n FROM public.interaction_tokens WHERE chat_id=${f.chatId} AND kind='invoice_payload'`;assert.equal(count!.n,0);
    await db`UPDATE app_private.video_deliveries SET eligible_at=clock_timestamp()-interval '1 second' WHERE delivery_id=${result.delivery_id!}`;
    const claimed=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:result.delivery_id});
    await service.evaluate({interaction_mode:'finalize_video_delivery',delivery_id:result.delivery_id,claim_token:claimed.claim_token,delivery_success:true,sent_message_id:f.panel});
    const context=await service.evaluate({interaction_mode:'video_context',chat_id:f.chatId,telegram_chat_id:f.telegram,scene_session_id:f.scene,media_signature:f.signature,panel_message_id:f.panel});
    assert.equal(context.video?.consumed,true);assert.equal(context.video?.animate_callback_data,undefined);
  });
  await t.test('PAY-01/02/03: RU, EN and AR offer Stars for every Telegram product at its immutable invoice amount',async(st)=>{
    const {config}=await import('../src/config.js');
    const origSbp=config.SBP_ENABLED,origUrl=config.GATEWAY_PUBLIC_URL;
    config.SBP_ENABLED=true;config.GATEWAY_PUBLIC_URL='https://merchant.invalid';
    st.after(()=>{config.SBP_ENABLED=origSbp;config.GATEWAY_PUBLIC_URL=origUrl;});
    const {buildApp}=await import('../src/server.js');
    const http=buildApp({logger:false,mediaCommerceDecisionService:service,sbpCheckoutService:service});
    const origin=await http.listen({host:'127.0.0.1',port:0});st.after(()=>http.close());
    const gateway=async(input:Record<string,unknown>)=>{
      const result=await fetch(origin+'/v1/media-commerce-decision',{method:'POST',headers:{'content-type':'application/json','x-internal-api-key':config.INTERNAL_API_KEY},body:JSON.stringify(input)});
      assert.equal(result.status,200);return result.json() as ReturnType<typeof service.evaluate>;
    };
    for(const language of ['ru','en','ar'] as const){
      const f=await fixture();await accounts.updateMe(f.userId,{language});
      const click=(token:string)=>gateway({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,
        inbound_message_id:f.panel,callback_data:token,raw_update:{callback_query:{message:{message_id:f.panel,chat:{id:f.telegram},reply_markup:f.markup}}}});
      const select=async(token:string,key:string)=>{const stage=await click(token);
        const product=stage.commerce_ui!.products.find(p=>p.feature_key===key);
        assert.ok(product,language+' '+key+' product: '+stage.reason);
        return click(product.callback_data!);};
      const check=async(key:string,response:Awaited<ReturnType<typeof click>>)=>{
        assert.equal(response.commerce_ui?.step,'payment',language+' '+key+' '+response.reason);
        const options=response.commerce_ui!.payment_options!;
        assert.deepEqual(options.map(o=>o.source),['stars'],language+' '+key);
        for(const opt of options){
          const [stored]=await db`SELECT chat_id,action_kind,payload_json,amount,currency FROM public.interaction_tokens WHERE token=${opt.token}`;
          assert.equal(Number(stored!.chat_id),f.chatId);assert.equal(stored!.amount,opt.amount);assert.equal(stored!.currency,opt.currency);
          if(opt.source==='stars'){
            assert.match(opt.checkout_url,/^https:\/\/example\.invalid\/pay\//);
            const valid=await gateway({event_type:'payment.pre_checkout.received',chat_id:f.chatId,invoice_payload:opt.token,
              pre_checkout_query_id:'check-'+opt.token,payment_currency:'XTR',payment_total_amount:opt.amount});
            assert.equal(valid.precheckout_ok,true,key+' '+valid.reason);
          }
          if(key==='scene_unlock'||key.includes('video_pass'))assert.equal(stored!.payload_json.duration_days,7);
        }
      };
      const subscription=async()=>{
        const menu=await service.evaluate({interaction_mode:'subscription_offer',chat_id:f.chatId,telegram_chat_id:f.telegram,scene_session_id:f.scene,
          subscription_offer_reason:'subscription_command',idempotency_key:'matrix-'+randomUUID()});
        await service.evaluate({interaction_mode:'finalize_subscription_offer',chat_id:f.chatId,offer_message_id:f.panel,
          subscription_invoice_tokens:menu.subscription_invoice_tokens});
        return menu;
      };
      const menu=await subscription();
      const before=await db`SELECT count(*)::int AS n FROM public.interaction_tokens WHERE chat_id=${f.chatId} AND kind='invoice_payload'`;
      const sceneStep=await click(f.initial.commerce_ui!.actions.scene!);
      const back=await click(sceneStep.commerce_ui!.actions.back!);
      assert.ok(back.commerce_ui?.actions.scene);assert.ok(back.commerce_ui?.actions.video);
      const wrong=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram+1,
        callback_data:sceneStep.commerce_ui!.products[0]!.callback_data!,inbound_message_id:f.panel+1});
      assert.equal(wrong.operation,'noop');
      const after=await db`SELECT count(*)::int AS n FROM public.interaction_tokens WHERE chat_id=${f.chatId} AND kind='invoice_payload'`;
      assert.equal(after[0]!.n,before[0]!.n,'stage 1, back and foreign click never create a payment attempt');
      for(const key of ['base','full'])await check(key,await click(menu.commerce_ui!.products.find(p=>p.feature_key===key)!.callback_data!));
      await check('scene_unlock',await select(f.initial.commerce_ui!.actions.scene!,'scene_unlock'));
      await check('video_pass',await select(f.initial.commerce_ui!.actions.scene!,'video_pass'));
      await check('video_unlock',await select(f.initial.commerce_ui!.actions.video!,'video_unlock'));
      const photoToken='photo-matrix-'+randomUUID(),entry='photo-pay-'+randomUUID();
      const common={kind:'button_callback',chat_id:f.chatId,turn_no:0,scene_session_id:f.scene,status:'active',expires_at:null};
      await repo.upsertCallbackTokens([
        {...common,token:photoToken,action_kind:'free_photo_unlock',payload_json:{photo_sku:'tg_photo',current_uuid:f.photo,target_message_id:f.panel,media_signature:f.signature,base_price_xtr:100}},
        {...common,token:entry,action_kind:'commerce_photo_pay',payload_json:{surface:'daily_photos',user_id:f.userId,telegram_chat_id:f.telegram,target_message_id:f.panel,media_signature:f.signature,source_photo:f.photo,photo_token:photoToken}},
      ]);
      await check('photo_unlock',await click(entry));
      const paidScene=await select(f.initial.commerce_ui!.actions.scene!,'scene_unlock');
      const source=paidScene.commerce_ui!.payment_options!.find(o=>o.source==='stars')!;
      const charge={event_type:'payment.success.received',chat_id:f.chatId,invoice_payload:source.token,payment_currency:'XTR',payment_total_amount:source.amount,telegram_payment_charge_id:'g4-'+source.token,provider_payment_charge_id:'provider-'+source.token};
      await gateway(charge);await gateway(charge);
      const [grant]=await db`SELECT status,telegram_payment_charge_id FROM public.interaction_tokens WHERE token=${source.token}`;
      assert.deepEqual({...grant},{status:'fulfilled',telegram_payment_charge_id:charge.telegram_payment_charge_id});

      const upgrade=await select(f.initial.commerce_ui!.actions.scene!,'video_pass');
      assert.equal(upgrade.commerce_ui!.products[0]!.purchase_variant,'scene_unlock_upgrade');
      await check('video_pass upgrade',upgrade);
      const expired=upgrade.commerce_ui!.payment_options!.find(o=>o.source==='stars')!;
      await db`UPDATE public.chat_scene_sessions SET scene_access_unlocked_at=now()-interval '8 days' WHERE chat_id=${f.chatId} AND scene_session_id=${f.scene}`;
      const stale=await service.evaluate({event_type:'payment.pre_checkout.received',chat_id:f.chatId,invoice_payload:expired.token,
        pre_checkout_query_id:'expired-'+expired.token,payment_currency:'XTR',payment_total_amount:expired.amount});
      assert.equal(stale.precheckout_ok,false);assert.equal(stale.reason,'video_invoice_stale');
      await db`UPDATE public.users SET subscription_sku='tg_base',subscription_until=now()+interval '1 day',subscription_tier='base',subscription_tier_sku='tg_base' WHERE user_id=${f.userId}`;
      const renewed=await subscription();
      const full=await click(renewed.commerce_ui!.products.find(p=>p.feature_key==='full')!.callback_data!);
      const [fullRow]=await db`SELECT payload_json FROM public.interaction_tokens WHERE token=${full.commerce_ui!.payment_options![0]!.token}`;
      assert.equal(fullRow!.payload_json.subscription_change,'upgrade');await check('base to full',full);
    }
  });
  await t.test('VideoPass delivers a pose-only fallback with its own source photo and no new invoice',async()=>{
    const f=await fixture();
    await db`UPDATE public.video_catalog SET status='disabled' WHERE video_id=${f.video}`;
    const poseSignature=f.signature.replace('_sitting_','_standing_'),posePhoto=randomUUID();
    await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status)
      VALUES(1,${posePhoto},${poseSignature},'media_bucket',${posePhoto+'.jpg'},'ready')`;
    const [fallback]=await db`INSERT INTO public.video_catalog(character_i,media_signature,source_photo_uuid,storage_path,status)
      VALUES(1,${poseSignature},${posePhoto},${randomUUID()+'.mp4'},'ready') RETURNING video_id`;
    const passToken='test-video-pass-'+randomUUID();
    await db`INSERT INTO public.interaction_tokens(token,kind,chat_id,scene_session_id,sku,action_kind,payload_json,status,payment_source,amount,currency,amount_xtr,paid_at)
      VALUES(${passToken},'invoice_payload',${f.chatId},${f.scene},'tg_pass','feature_payment',${db.json({feature_key:'video_pass',duration_days:7})},'paid','stars',100,'XTR',100,now())`;
    assert.equal(await videos.activateVideoPass(passToken,f.chatId),1);
    const activated=await videos.context({chat_id:f.chatId,scene_session_id:f.scene,media_signature:f.signature,
      panel_message_id:f.panel,requested_photo_uuid:f.photo});
    assert.equal(activated.video_pass_active,true);
    assert.equal(activated.video?.video_id,fallback!.video_id,'VideoPass selection prefers the pose-only fallback clip');
    const context=await service.evaluate({interaction_mode:'video_context',chat_id:f.chatId,telegram_chat_id:f.telegram,scene_session_id:f.scene,
      media_signature:f.signature,panel_message_id:f.panel,current_uuid:f.photo});
    assert.ok(context.video?.animate_callback_data);
    const invoices=async()=>Number((await db`SELECT count(*)::int AS n FROM public.interaction_tokens
      WHERE chat_id=${f.chatId} AND kind='invoice_payload'`)[0]!.n);
    const before=await invoices();
    const deliver=()=>service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,inbound_message_id:f.panel,
      callback_data:context.video!.animate_callback_data!,raw_update:{callback_query:{message:{message_id:f.panel,chat:{id:f.telegram},reply_markup:f.markup}}}});
    const result=await deliver();
    assert.equal(result.operation,'video_delivery_required');
    assert.equal(await invoices(),before,'VideoPass delivery never creates a new invoice');
    assert.equal(result.requested_photo_uuid,f.photo);assert.equal(result.source_photo_uuid,posePhoto);assert.equal(result.same_photo,false);
    assert.ok(result.source_photo_reveal_at&&result.eligible_at&&result.source_photo_reveal_at<result.eligible_at);
    const [row]=await db`SELECT video_id,source_photo_uuid,photo_message_id FROM app_private.video_deliveries WHERE delivery_id=${result.delivery_id!}`;
    assert.equal(row!.video_id,fallback!.video_id);assert.equal(row!.source_photo_uuid,posePhoto);assert.equal(Number(row!.photo_message_id),f.panel);
    const again=await deliver();assert.equal(again.delivery_id,result.delivery_id);
    const [count]=await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE chat_id=${f.chatId} AND photo_message_id=${f.panel}`;
    assert.equal(count!.n,1);
    await db`UPDATE app_private.video_deliveries SET eligible_at=clock_timestamp()-interval '1 second' WHERE delivery_id=${result.delivery_id!}`;
    const claimed=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:result.delivery_id});
    assert.equal(claimed.operation,'video_delivery_claimed');
    assert.equal(claimed.source_photo_uuid,posePhoto);assert.equal(claimed.same_photo,false);
    assert.ok(claimed.source_photo_url?.includes(posePhoto));
    assert.equal(claimed.target_message_id,f.panel);
  });
  await t.test('pose-only fallback delivers its own source photo and reuses the frozen delivery',async()=>{
    const f=await fixture();
    const poseSignature=f.signature.replace('_sitting_','_standing_'),posePhoto=randomUUID();
    await db`UPDATE public.video_catalog SET status='disabled' WHERE video_id=${f.video}`;
    await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status) VALUES(1,${posePhoto},${poseSignature},'media_bucket',${posePhoto+'.jpg'},'ready')`;
    const [fallback]=await db`INSERT INTO public.video_catalog(character_i,media_signature,source_photo_uuid,storage_path,status) VALUES(1,${poseSignature},${posePhoto},${randomUUID()+'.mp4'},'ready') RETURNING video_id`;
    const context=await service.evaluate({interaction_mode:'video_context',chat_id:f.chatId,telegram_chat_id:f.telegram,scene_session_id:f.scene,
      media_signature:f.signature,panel_message_id:f.panel,current_uuid:f.photo});
    assert.ok(context.video?.animate_callback_data);
    const options=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,inbound_message_id:f.panel,
      callback_data:context.video.animate_callback_data,raw_update:{callback_query:{message:{message_id:f.panel,chat:{id:f.telegram},reply_markup:f.markup}}}});
    const selected=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,inbound_message_id:f.panel,
      callback_data:options.commerce_ui!.products.find(p=>p.feature_key==='video_unlock')!.callback_data});
    const token=selected.commerce_ui!.payment_options![0]!.token;
    const [snapshot]=await db`SELECT payload_json FROM public.interaction_tokens WHERE token=${token}`;
    assert.equal(snapshot!.payload_json.video_id,fallback!.video_id);
    assert.equal(snapshot!.payload_json.media_signature,f.signature);
    assert.equal(snapshot!.payload_json.video_media_signature,poseSignature);
    assert.equal(snapshot!.payload_json.source_photo_uuid,posePhoto);
    const first=await pay(f.chatId,token);assert.equal(first.operation,'video_delivery_required');
    assert.equal(first.requested_photo_uuid,f.photo);assert.equal(first.source_photo_uuid,posePhoto);assert.equal(first.same_photo,false);
    assert.ok(first.source_photo_reveal_at&&first.eligible_at&&first.source_photo_reveal_at<first.eligible_at);
    const [row]=await db`SELECT video_id,source_photo_uuid FROM app_private.video_deliveries WHERE delivery_id=${first.delivery_id!}`;
    assert.equal(row!.video_id,fallback!.video_id);assert.equal(row!.source_photo_uuid,posePhoto);
    const again=await pay(f.chatId,token);assert.equal(again.delivery_id,first.delivery_id);
    const [count]=await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE payment_token=${token}`;assert.equal(count!.n,1);
  });
  await t.test('MULTI-01: one panel delivers two sequential clips and keeps one navigation',async()=>{
    const f=await fixture();
    await db`UPDATE public.users SET subscription_sku='tg_full',subscription_until=now()+interval '30 days',subscription_tier='full',subscription_tier_sku='tg_full' WHERE user_id=${f.userId}`;
    const second=randomUUID();
    await db`INSERT INTO public.video_catalog(video_id,character_i,media_signature,source_photo_uuid,storage_path,status,selection_priority)
      VALUES(${second},1,${f.signature},${f.photo},${second+'.mp4'},'ready',-10)`;
    const deliver=async(deliveryId:string)=>{
      await db`UPDATE app_private.video_deliveries SET eligible_at=clock_timestamp()-interval '1 second' WHERE delivery_id=${deliveryId}`;
      const claimed=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:deliveryId});
      assert.equal(claimed.operation,'video_delivery_claimed');
      const done=await service.evaluate({interaction_mode:'finalize_video_delivery',delivery_id:deliveryId,claim_token:claimed.claim_token,delivery_success:true,sent_message_id:f.panel});
      assert.equal(done.delivered,true);
      return done;
    };
    const first=await callback(f);assert.equal(first.operation,'video_delivery_required');
    assert.equal(first.needs_source_photo_reveal,false);
    const done=await deliver(first.delivery_id!);
    const keyboard=(done.reply_markup as {inline_keyboard:Array<Array<{text:string;callback_data:string}>>}).inline_keyboard;
    const restored=keyboard.at(-1)![0]!;
    assert.ok(restored.text,'the delivered panel re-offers the next clip');
    assert.match(restored.callback_data,/^btn_/);
    assert.equal(done.video_control_tokens?.includes(restored.callback_data),false);
    const next=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,inbound_message_id:f.panel,
      callback_data:restored.callback_data,raw_update:{callback_query:{from:{id:f.telegram},message:{message_id:f.panel,chat:{id:f.telegram},reply_markup:done.reply_markup}}}});
    assert.equal(next.operation,'video_delivery_required');
    assert.notEqual(next.delivery_id,first.delivery_id);
    const [row]=await db`SELECT video_id FROM app_private.video_deliveries WHERE delivery_id=${next.delivery_id!}`;
    assert.equal(row!.video_id,second);
    const secondDone=await deliver(next.delivery_id!);
    assert.equal(secondDone.needs_source_photo_reveal,false);
    const [table]=await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE chat_id=${f.chatId} AND photo_message_id=${f.panel} AND status='delivered'`;
    assert.equal(table!.n,2);
    const [chat]=await db`SELECT chat_code FROM public.chat_state WHERE chat_id=${f.chatId}`;
    const webHistory=await accounts.history(f.userId,chat!.chat_code);
    assert.deepEqual(webHistory.messages.filter(message=>message.media_kind==='video').map(message=>message.video_delivery_id),[first.delivery_id,next.delivery_id]);
    const navigation=secondDone.panel_navigation_row??[];
    assert.equal(navigation.length,3);
    assert.equal(navigation[1]!.text,'3/3','both clips stay in the panel history with one page counter');
  });
  await t.test('MULTI-02: a paired source photo is revealed once for the whole panel',async()=>{
    const f=await fixture();
    await db`UPDATE public.users SET subscription_sku='tg_full',subscription_until=now()+interval '30 days',subscription_tier='full',subscription_tier_sku='tg_full' WHERE user_id=${f.userId}`;
    await db`UPDATE public.video_catalog SET status='disabled' WHERE video_id=${f.video}`;
    const poseSignature=f.signature.replace('_sitting_','_standing_'),posePhoto=randomUUID();
    await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status)
      VALUES(1,${posePhoto},${poseSignature},'media_bucket',${posePhoto+'.jpg'},'ready')`;
    await db`INSERT INTO public.video_catalog(character_i,media_signature,source_photo_uuid,storage_path,status)
      VALUES(1,${poseSignature},${posePhoto},${randomUUID()+'.mp4'},'ready')`;
    const context=await service.evaluate({interaction_mode:'video_context',chat_id:f.chatId,telegram_chat_id:f.telegram,scene_session_id:f.scene,
      media_signature:f.signature,panel_message_id:f.panel,current_uuid:f.photo});
    assert.ok(context.video?.animate_callback_data);
    const first=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,inbound_message_id:f.panel,
      callback_data:context.video.animate_callback_data,raw_update:{callback_query:{message:{message_id:f.panel,chat:{id:f.telegram},reply_markup:f.markup}}}});
    assert.equal(first.operation,'video_delivery_required');
    assert.equal(first.source_photo_uuid,posePhoto);assert.equal(first.needs_source_photo_reveal,true);
    assert.ok(Date.parse(first.source_photo_reveal_at!)-Date.parse(first.eligible_at!)<0);
    const [stored]=await db`SELECT created_at,source_photo_reveal_at FROM app_private.video_deliveries WHERE delivery_id=${first.delivery_id!}`;
    assert.ok(Date.parse(stored!.source_photo_reveal_at)-Date.parse(stored!.created_at)>=1900,'an unseen source photo waits before the reveal');
    const [again]=await db`INSERT INTO public.video_catalog(character_i,media_signature,source_photo_uuid,storage_path,status,selection_priority)
      VALUES(1,${poseSignature},${posePhoto},${randomUUID()+'.mp4'},'ready',-10) RETURNING video_id`;
    await db`UPDATE app_private.video_deliveries SET eligible_at=clock_timestamp()-interval '1 second' WHERE delivery_id=${first.delivery_id!}`;
    const claimed=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:first.delivery_id!});
    assert.equal(claimed.needs_source_photo_reveal,true,'the delivery itself never proves that its own photo was shown');
    const done=await service.evaluate({interaction_mode:'finalize_video_delivery',delivery_id:first.delivery_id!,claim_token:claimed.claim_token,delivery_success:true,sent_message_id:f.panel});
    const keyboard=(done.reply_markup as {inline_keyboard:Array<Array<{text:string;callback_data:string}>>}).inline_keyboard;
    const restored=keyboard.at(-1)![0]!;
    const second=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,inbound_message_id:f.panel,
      callback_data:restored.callback_data,raw_update:{callback_query:{from:{id:f.telegram},message:{message_id:f.panel,chat:{id:f.telegram},reply_markup:done.reply_markup}}}});
    assert.equal(second.operation,'video_delivery_required');
    assert.equal(second.source_photo_uuid,posePhoto);
    assert.equal(second.needs_source_photo_reveal,false,'the same source photo is already part of the panel');
    const [secondRow]=await db`SELECT created_at,source_photo_reveal_at,video_id FROM app_private.video_deliveries WHERE delivery_id=${second.delivery_id!}`;
    assert.equal(secondRow!.video_id,again!.video_id);
    assert.ok(Date.parse(secondRow!.source_photo_reveal_at)-Date.parse(secondRow!.created_at)<1000,'a known source photo needs no new reveal');
    const history=await videos.listDeliveredPanelVideos(f.chatId,f.panel);
    assert.equal(history.length,1);
    assert.equal(history[0]!.source_photo_uuid,posePhoto);
  });
  await t.test('MULTI-03: a completed clip never funds the next one and its token is replayed safely',async()=>{
    const f=await fixture();
    const second=randomUUID();
    await db`INSERT INTO public.video_catalog(video_id,character_i,media_signature,source_photo_uuid,storage_path,status,selection_priority)
      VALUES(${second},1,${f.signature},${f.photo},${second+'.mp4'},'ready',-10)`;
    const options=await callback(f);assert.equal(options.operation,'video_ui_ready');
    const selected=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,inbound_message_id:f.panel,
      callback_data:options.commerce_ui!.products.find(p=>p.feature_key==='video_unlock')!.callback_data});
    const firstToken=selected.commerce_ui!.payment_options![0]!.token;
    const [firstSnapshot]=await db`SELECT payload_json FROM public.interaction_tokens WHERE token=${firstToken}`;
    assert.equal(firstSnapshot!.payload_json.video_id,f.video);
    const first=await pay(f.chatId,firstToken);assert.equal(first.operation,'video_delivery_required');
    await db`UPDATE app_private.video_deliveries SET eligible_at=clock_timestamp()-interval '1 second' WHERE delivery_id=${first.delivery_id!}`;
    const claimed=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:first.delivery_id!});
    const done=await service.evaluate({interaction_mode:'finalize_video_delivery',delivery_id:first.delivery_id!,claim_token:claimed.claim_token,delivery_success:true,sent_message_id:f.panel});
    assert.equal(done.delivered,true);
    assert.equal((await pay(f.chatId,firstToken)).reason,'payment_already_fulfilled');
    const stale=await callback(f);assert.notEqual(stale.operation,'video_delivery_required');
    assert.equal(stale.callback_valid,false,'the old request token is frozen to the delivered clip');
    const [count]=await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE payment_token=${firstToken}`;assert.equal(count!.n,1);
    const keyboard=(done.reply_markup as {inline_keyboard:Array<Array<{text:string;callback_data:string}>>}).inline_keyboard;
    const restored=keyboard.at(-1)![0]!;
    const next=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,inbound_message_id:f.panel,
      callback_data:restored.callback_data,raw_update:{callback_query:{from:{id:f.telegram},message:{message_id:f.panel,chat:{id:f.telegram},reply_markup:done.reply_markup}}}});
    assert.equal(next.operation,'video_ui_ready');
    const secondSelected=await service.evaluate({event_type:'callback_query.received',chat_id:f.chatId,telegram_chat_id:f.telegram,inbound_message_id:f.panel,
      callback_data:next.commerce_ui!.products.find(p=>p.feature_key==='video_unlock')!.callback_data});
    const secondToken=secondSelected.commerce_ui!.payment_options![0]!.token;
    assert.notEqual(secondToken,firstToken);
    const [secondSnapshot]=await db`SELECT payload_json FROM public.interaction_tokens WHERE token=${secondToken}`;
    assert.equal(secondSnapshot!.payload_json.video_id,second,'the next purchase freezes the next clip');
    const paid=await pay(f.chatId,secondToken);assert.equal(paid.operation,'video_delivery_required');
    assert.notEqual(paid.delivery_id,first.delivery_id);
    assert.equal((await pay(f.chatId,firstToken)).reason,'payment_already_fulfilled');
    const [total]=await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE chat_id=${f.chatId}`;assert.equal(total!.n,2);
    const [old]=await db`SELECT count(*)::int AS n FROM app_private.video_deliveries WHERE payment_token=${firstToken}`;assert.equal(old!.n,1);
  });

});
