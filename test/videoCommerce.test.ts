import {setMediaPlanFixture} from './support/commerceConfig.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { installTestEnv, testTelegramUxCopy } from './testEnv.js';
import type { VideoContext, VideoDelivery } from '../src/modules/media/videoRepository.js';
import type { CommerceCapabilitiesV1, InteractionTokenRow, MediaCommerceDecisionResponse, StoredInvoiceToken } from '../src/mediaCommerceTypes.js';
installTestEnv();
process.env.MEDIA_VIDEO_ENABLED='true';
const plan = {sku:'base',amount_xtr:100,amount_rub:230,title:'Base',description:'Диалоги и фотографии',label:'Plan',button_text:'Buy'};
setMediaPlanFixture('subscriptions',[{...plan,days:7},{...plan,sku:'base_long',days:60},{...plan,sku:'full',tier:'full',days:30,amount_xtr:391,amount_rub:1279}]);
setMediaPlanFixture('photos',[{...plan,sku:'photo'}]);
setMediaPlanFixture('actions',[{...plan,sku:'unlock',feature_key:'scene_unlock'},{...plan,sku:'video',feature_key:'video_unlock'},{...plan,sku:'pass',feature_key:'video_pass'}]);
process.env.SBP_ENABLED='false';
const {config}=await import('../src/config.js');
const {parseStrictJsonObject}=await import('../src/mediaCommerceRepository/shared.js');
const {videoInvoiceAllowed}=await import('../src/modules/access/videoEligibility.js');
const {calculateFullUpgrade,roundUpgradePrice,resolveSubscriptionPlans,mergeBaseOrder}=await import('../src/modules/products/plans.js');
const {MediaCommerceDecisionService}=await import('../src/application/mediaCommerceDecision.js');
const {buildSubscriptionPaymentInputs,getPaymentPrices}=await import('../src/modules/commerce/subscriptionFlow.js');
const {runWithMediaLocalization}=await import('../src/mediaLocalization.js');
type Repo=ConstructorParameters<typeof MediaCommerceDecisionService>[0];
type VideoRepo=NonNullable<ConstructorParameters<typeof MediaCommerceDecisionService>[3]>;
const videoId='00000000-0000-4000-8000-000000000001';
const deliveryId='00000000-0000-4000-8000-000000000002';
const photoId='11111111-1111-4111-8111-111111111111';
const context:VideoContext={video:{video_id:videoId,bucket_name:'videos',storage_path:'one.mp4',requested_photo_uuid:photoId,
  source_photo_uuid:photoId,media_signature:'signature',source_photo_bucket_name:'photos',source_photo_storage_path:'one.jpg'},full_active:false,video_pass_active:false,
  subscription_sku:null,subscription_until:null,panel_delivered:false,scene_active:true};
const delivery:VideoDelivery={delivery_id:deliveryId,status:'pending',eligible_at:'2026-10-28T12:00:05Z',video_id:videoId,
  photo_message_id:77,telegram_chat_id:900,source:'telegram',bucket_name:'videos',storage_path:'one.mp4',chat_id:1,
  requested_photo_uuid:photoId,source_photo_uuid:photoId,source_photo_bucket_name:'photos',source_photo_storage_path:'one.jpg',same_photo:true,
  payment_token:'pay_v_fixture_u:stars',current_reply_markup:{inline_keyboard:[
    [{text:'SBP',url:'https://gateway.example/v1/pay/sbp/pay_v_fixture_u%3Asbp'}]
  ]}};
const localization={
  async getTelegramCopy(){return testTelegramUxCopy;},
  async getPaymentMethods():Promise<Array<'stars'|'sbp'>>{return config.SBP_ENABLED ? ['sbp','stars'] : ['stars'];},
  async getNamespace(){return {};},
};
const withLocalization=<T>(execute:()=>T)=>runWithMediaLocalization({
  language:'ru',uxCopy:testTelegramUxCopy,
  paymentMethods:(config.SBP_ENABLED ? ['sbp','stars'] : ['stars']) as Array<'stars'|'sbp'>,
  commerceCopy:{},
},execute);

async function click(service:InstanceType<typeof MediaCommerceDecisionService>,token:string,panel=77) {
  return service.evaluate({event_type:'callback_query.received',chat_id:1,telegram_chat_id:900,inbound_message_id:panel,callback_data:token});
}
function setup(overrides:Partial<VideoContext>={}, paidSceneUnlockToken: string | null = null,language:'ru'|'en'|'ar'='ru',
  giftCredits:{videoUnlocks?:number;videoPasses?:number}={}) {
  let currentLanguage=language;
  const tokens=new Map<string,InteractionTokenRow>();
  const requests:unknown[]=[];
  let claimed=false;
  let currentDelivery=delivery;
  let preparedDelivery=false;
  let videoPassActive=!!overrides.video_pass_active;
  let freeVideoUnlocks=giftCredits.videoUnlocks??0;
  let freeVideoPasses=giftCredits.videoPasses??0;
  const redeemedGifts=new Set<string>();
  const invoices:unknown[]=[];
  const storedInvoices = new Map<string, StoredInvoiceToken>();
  const recordInvoice = (input: Record<string, unknown>) => {
    invoices.push(input);
    const token = String(input.token);
    const link = 'https://pay.test/' + token;
    const row = {...input, stored:true, status:'invoice_sent', invoice_link:link, checkout_url:link} as StoredInvoiceToken;
    storedInvoices.set(token, row);
    return row;
  };
  const repo={
    async getTelegramCreditState(){return {user_id:'owner',balance:0,held:false};},
    async loadAccountLanguage(){return currentLanguage;},
    async upsertInvoiceToken(row:Record<string,unknown>){return recordInvoice(row);},
    async upsertCallbackTokens(rows:InteractionTokenRow[]){rows.forEach(row=>tokens.set(row.token,row));return rows.length;},
    async loadCallbackToken(token:string){const row=tokens.get(token);return row ? {...row,found:true,requested_token:token} : null;},
    async loadCallbackTokens(ids:string[]) {
      return ids.map(token => {
        const row = tokens.get(token);
        return row
          ? {...row, found:true, requested_token:token}
          : {
              requested_token:token,
              token:null,
              kind:null,
              chat_id:null,
              scene_session_id:null,
              turn_no:null,
              payload_json:null,
              status:null,
              action_kind:null,
              expires_at:null,
              found:false
            };
      });
    },
    async loadMediaContext(){return {unlocked_items_json:[{uuid:photoId,photo_url:'https://private.test/photo'}]};},
    async loadPhotoByUuid(){return {photo_url:'https://private.test/photo'};},
    async upsertInvoiceTokens(rows:Record<string,unknown>[]){return rows.map(recordInvoice);},
    async loadAbTestAssignment(){return null;},
    async storeAbTestAssignment(_chatId:number,_key:string,assignment:unknown){return assignment;},
    async loadActiveSubscriptionOfferId(){return null;},
    async loadStoredInvoiceTokens(ids:string[]){return ids.flatMap(id=>storedInvoices.get(id) ?? []);},
    async loadFreeCredits(){return {free_scene_unlocks:0};},
    async authorizeDailyPhoto(){return {mode:'free', dispatchBy:new Date(Date.now() + 60_000).toISOString()};},
    async loadSceneAccessStatus(){return {subscription_active:!!overrides.subscription_sku,scene_is_active:true,active_scene_session_id:'scene',scene_access_active:!!paidSceneUnlockToken};},
  } as unknown as Repo;
  const videos={
    async context(){return {...context,...overrides,video_pass_active:videoPassActive,
      ...(preparedDelivery?{delivery:currentDelivery}:{})};},
    async passOfferContext(){return {scene_session_id:'scene',user_id:'owner',available:!!({...context,...overrides}).video && !overrides.panel_delivered,
      paid_scene_unlock_token:paidSceneUnlockToken,subscription_active:!!overrides.subscription_sku,full_active:!!overrides.full_active,
      video_pass_active:videoPassActive,scene_access_active:!!paidSceneUnlockToken,
      free_video_unlocks:freeVideoUnlocks,free_video_passes:freeVideoPasses};},
    async storePanel(...args:unknown[]){requests.push(args);},
    async activateVideoPass(){videoPassActive=true;return 1;},
    async prepareDelivery(request:Record<string,unknown>){requests.push(request);const token=String(request.payment_token??'');
      if(token&&!redeemedGifts.has(token)){redeemedGifts.add(token);freeVideoUnlocks--;}
      preparedDelivery=true;return delivery;},
    async redeemFreeVideoPass(token:string){if(redeemedGifts.has(token))return 1;if(freeVideoPasses<=0)return 0;
      redeemedGifts.add(token);freeVideoPasses--;videoPassActive=true;return 1;},
    async getDelivery(){return currentDelivery;},
    async listDeliveredPanelVideos(){return [];},
    async claimDelivery(){if(claimed)return null;claimed=true;currentDelivery={...currentDelivery,status:'sending'};return currentDelivery;},
    async completeDelivery(){currentDelivery={...delivery,status:'delivered',telegram_message_id:77,current_reply_markup:{inline_keyboard:[[{text:'Next',callback_data:'photo_next'}]]}};return currentDelivery;},
    async failDelivery(...args:unknown[]){requests.push(args);currentDelivery={...delivery,status:args[3]?'failed':'uncertain'};return currentDelivery;},
  } as unknown as VideoRepo;
  const service=new MediaCommerceDecisionService(repo,{async createStarsInvoice(){throw Error('Unexpected Stars call');}},null,videos,
    async()=> 'https://private.test/signed',localization);
  return {service,repo,videos,tokens,requests,invoices,storedInvoices,gifts:()=>({videoUnlocks:freeVideoUnlocks,videoPasses:freeVideoPasses}),
    setLanguage(value:'ru'|'en'){currentLanguage=value;}};
}

test('upgrade uses nominal Base separately per currency, no remaining-term factor',()=>{
  assert.deepEqual(calculateFullUpgrade({amount_xtr:600,amount_rub:1600},{amount_xtr:200,amount_rub:700},10),{amount_xtr:369,amount_rub:819,amount_crd:null,original_amount_crd:null});
  assert.deepEqual(calculateFullUpgrade({amount_xtr:100,amount_rub:10},{amount_xtr:100,amount_rub:20},0),{amount_xtr:0,amount_rub:0,amount_crd:null,original_amount_crd:null});
});
test('merged Base order uses existing per-currency upgrade amounts and preserves ties',()=>{
  const original=config.MEDIA_SUBSCRIPTION_PLANS_JSON;
  const base=original.find(plan=>plan.sku==='base')!;
  const full=original.find(plan=>plan.tier==='full')!;
  try {
    config.MEDIA_SUBSCRIPTION_PLANS_JSON=[
      {...base,sku:'short',amount_xtr:100,amount_rub:200,amount_crd:100},
      {...base,sku:'best',amount_xtr:250,amount_rub:400,amount_crd:300},
      {...base,sku:'same-as-best',amount_xtr:250,amount_rub:400,amount_crd:300},
      {...base,sku:'unavailable',amount_xtr:10000,amount_rub:10000,amount_crd:10000},
      {...full,amount_xtr:700,amount_rub:1200,amount_crd:800},
    ];
    const order=mergeBaseOrder();
    assert.ok(order.best!<order.short!);
    assert.equal(order.best,order['same-as-best']);
    assert.ok(order.short!<order.unavailable!,'a zero, non-payable quote does not become the cheapest upgrade');
    // Different rails can disagree. Neither customer's offer dominates the other.
    config.MEDIA_SUBSCRIPTION_PLANS_JSON=[{...base,sku:'a',amount_xtr:250,amount_rub:100},
      {...base,sku:'b',amount_xtr:100,amount_rub:250},full];
    assert.equal(mergeBaseOrder().a,mergeBaseOrder().b);
  } finally { config.MEDIA_SUBSCRIPTION_PLANS_JSON=original; }
});
test('ending 9 rounding is predictable and never undercharges positive raw value',()=>{
  for(const value of [0.01,1,8.9,9,9.0001,10,18.99,19,199.7,10000]){
    const result=roundUpgradePrice(value);assert.equal(result%10,9);assert.ok(result>=value);assert.ok(result-value<10 || result===9);
  }
  assert.equal(roundUpgradePrice(0),0);assert.equal(roundUpgradePrice(-9),0);assert.throws(()=>roundUpgradePrice(NaN));
});
test('Full discount retains precision until the final upgrade rounding',()=>{
  const old=config.MEDIA_FULL_DISCOUNT_PERCENT;config.MEDIA_FULL_DISCOUNT_PERCENT=17;
  try {const full=resolveSubscriptionPlans().find(plan=>plan.tier==='full')!;
    assert.equal(full.upgrade_full_amount_xtr,391*.83);
    assert.deepEqual(calculateFullUpgrade(full,{amount_xtr:100,amount_rub:230},13),{amount_xtr:199,amount_rub:729,amount_crd:null,original_amount_crd:null});
    assert.equal(resolveSubscriptionPlans().filter(plan=>plan.tier!=='full').length,2);
  }finally{config.MEDIA_FULL_DISCOUNT_PERCENT=old;}
});
test('subscription invoice snapshot freezes tier, upgrade source and discounts',()=>withLocalization(()=>{
  const row=buildSubscriptionPaymentInputs({chat_id:1,idempotency_key:'offer',subscription_offer_reason:'subscription_command',turn_limit:20,
    turns_today:2,turn_limit_reset_text:'midnight',sort_order:1,plan:{...plan,sku:'full',days:30,tier:'full',subscription_change:'upgrade',upgrade_base_sku:'base_long',upgrade_discount_percent:15}})[0]!;
  assert.equal(row.action_kind,'subscription_payment');assert.equal(row.payload_json.subscription_tier,'full');
  assert.equal(row.payload_json.subscription_change,'upgrade');assert.equal(row.payload_json.upgrade_base_sku,'base_long');assert.equal(row.payload_json.subscription_days,30);
}));
test('video context creates only callback metadata, with independent open-chat offer',async()=>{
  const {service,invoices,tokens}=setup();
  const result=await service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,scene_session_id:'scene',media_signature:'signature',panel_message_id:77});
  assert.equal(result.video?.available,true);assert.ok(result.video?.animate_callback_data);assert.ok(result.video?.chat_offer_callback_data);assert.equal(invoices.length,0);
  assert.ok(result.commerce_ui?.actions.video);assert.ok(result.commerce_ui?.actions.scene);
  assert.deepEqual(result.commerce_ui?.products.map(product=>product.feature_key),
    ['scene_unlock','video_unlock','video_pass','base','base','full']);
  assert.notEqual(result.commerce_ui.actions.video,result.commerce_ui.actions.scene);
  assert.equal(tokens.get(result.commerce_ui.actions.video!)?.action_kind,'video_request');
  assert.equal(tokens.get(result.commerce_ui.actions.scene!)?.action_kind,'commerce_scene');
  assert.equal(tokens.get(result.commerce_ui.actions.video!)?.payload_json.action_button_text,null);
  assert.equal(tokens.get(result.commerce_ui.actions.scene!)?.payload_json.action_button_text,null);
});
test('capabilities v1 exposes independent products, refresh and selected purchase without changing legacy',async()=>{
  const {service,tokens,invoices}=setup();
  const request={interaction_mode:'video_context' as const,chat_id:1,telegram_chat_id:900,scene_session_id:'scene',
    media_signature:'signature',current_uuid:photoId,panel_message_id:77};
  const legacy=await service.evaluate(request);
  assert.equal(legacy.commerce_capabilities,undefined);
  const result=await service.evaluate({...request,commerce_capabilities_version:1 as const,ui_origin:'media_panel'});
  const capabilities=result.commerce_capabilities!;
  assert.deepEqual(capabilities.context,{origin:'media_panel',kind:'photo',scene_session_id:'scene',message_id:77,
    current_uuid:photoId,media_signature:'signature'});
  assert.equal(tokens.get(capabilities.controls.refresh!)?.action_kind,'commerce_ui_refresh');
  const actionProducts=capabilities.products.filter(product=>['scene_unlock','video_unlock','video_pass'].includes(product.feature_key));
  assert.deepEqual(actionProducts.map(product=>[product.feature_key,product.purchase_context]),[
    ['scene_unlock','access_only'],['video_unlock','access_and_video'],['video_pass','access_only'],['video_pass','access_and_video'],
  ]);
  for(const product of actionProducts)assert.equal(tokens.get(product.callback_data!)?.action_kind,'commerce_pay');
  assert.ok(capabilities.products.every(product=>product.callback_data||product.payment_options?.length));
  for(const product of capabilities.products.filter(product=>product.subscription_tier)){
    assert.equal(tokens.get(product.callback_data!)?.action_kind,'commerce_subscriptions');
  }
  assert.equal(invoices.length,0);
  const subscription=capabilities.products.find(product=>product.subscription_tier)!;
  const selectedSubscription=await click(service,subscription.callback_data!);
  assert.equal(selectedSubscription.commerce_capabilities?.selected_purchase?.sku,subscription.sku);
  assert.ok(selectedSubscription.commerce_capabilities?.selected_purchase?.payment_options.length);
  assert.ok(selectedSubscription.commerce_capabilities?.products.some(product=>product.feature_key==='video_unlock'));

  const invoicesBeforeRefresh=invoices.length;
  const refreshed=await click(service,capabilities.controls.refresh!);
  assert.equal(refreshed.operation,'video_ui_ready');assert.equal(refreshed.commerce_capabilities?.version,1);
  assert.equal(invoices.length,invoicesBeforeRefresh,'refresh must not create payment attempts');
  const accessOnly=capabilities.products.find(product=>product.feature_key==='video_pass'&&product.purchase_context==='access_only')!;
  const selected=await click(service,accessOnly.callback_data!);
  assert.deepEqual([selected.commerce_capabilities?.selected_purchase?.feature_key,
    selected.commerce_capabilities?.selected_purchase?.purchase_context],['video_pass','access_only']);
  assert.ok(selected.commerce_capabilities?.selected_purchase?.payment_options.length);
  assert.ok(selected.commerce_capabilities?.products.some(product=>product.feature_key==='video_unlock'));
  const stale=await click(service,capabilities.controls.refresh!,78);
  assert.equal(stale.operation,'noop');assert.equal(stale.callback_valid,false);

  const unavailable=await setup({video:null}).service.evaluate({...request,commerce_capabilities_version:1});
  assert.equal(unavailable.commerce_capabilities?.products.some(product=>
    product.feature_key==='video_unlock'||product.feature_key==='video_pass'),false);
  const entitled=await setup({full_active:true}).service.evaluate({...request,commerce_capabilities_version:1});
  assert.equal(entitled.commerce_capabilities?.products.some(product=>
    ['scene_unlock','video_unlock','video_pass'].includes(product.feature_key)),false);
});

async function openPaidPhotoPanel() {
  const previousPhoto = '22222222-2222-4222-8222-222222222222';
  const photo = (uuid: string, sort_order: number) => ({uuid, sort_order, photo_url: 'https://private.test/' + uuid});
  type Button = {text:string; callback_data?:string; url?:string};
  const control = (token?: string): Button => { assert.ok(token); return {text:'Action', callback_data:token}; };
  const product = (caps: CommerceCapabilitiesV1, key: string) => {
    const match = caps.products.find(p => p.feature_key === key);
    assert.ok(match, key);
    return match;
  };
  const payment = (decision: MediaCommerceDecisionResponse) => {
    const option = decision.commerce_capabilities?.selected_purchase?.payment_options[0];
    assert.ok(option?.checkout_url);
    return {text:'Stars', url:option.checkout_url};
  };
  const {service, repo, videos, invoices, storedInvoices} = setup();
  const quota = config.DAILY_FREE_LIMITS_JSON.photos;
  repo.loadOfferStats = async input => ({
    ...input, chat_id:1, should_offer:true, subscription_active:false, subscription_sku:null,
    subscription_until:null, scene_access_active:false, delivered_in_scene:1, free_photos_today:quota - 1,
    total_available:4, unseen_available:3, existing_panel_message_id:null,
  });
  repo.loadMediaContext = async input => {
    const browsing = input.action_kind === 'photo_prev';
    return {...input, chat_id:1, photo_sku:'photo', subscription_active:false, subscription_sku:null,
      subscription_until:null, scene_access_active:false, delivered_in_scene:browsing ? 2 : 1,
      free_photos_today:browsing ? quota : quota - 1, total_available:4, unseen_available:browsing ? 2 : 3,
      unlocked_items_json:browsing ? [photo(previousPhoto, 1), photo(photoId, 2)] : [photo(previousPhoto, 1)],
      next_unseen_json:photo(browsing ? '33333333-3333-4333-8333-333333333333' : photoId, 3)};
  };
  const press = (button: Button, keyboard: Button[], panel=77) => {
    assert.ok(button.callback_data && keyboard.some(b => b.callback_data === button.callback_data));
    return service.evaluate({event_type:'callback_query.received', chat_id:1, telegram_chat_id:900,
      inbound_message_id:panel, callback_data:button.callback_data, commerce_capabilities_version:1,
      raw_update:{callback_query:{from:{id:900}, message:{message_id:panel, reply_markup:{inline_keyboard:keyboard.map(b => [b])}}}}});
  };
  const offer = await service.evaluate({interaction_mode:'prepare_offer', chat_id:1, telegram_chat_id:900,
    scene_session_id:'scene', turn_no:3, scene_turn_no:2, media_signature:'signature', base_price_xtr:100,
    photo_sku:'photo', should_offer:true, target_message_id:77, commerce_capabilities_version:1});
  const first = control(offer.commerce_capabilities?.controls.photo?.callback_data);
  const initial = await press(first, [first]);
  assert.equal(initial.selected_uuid, photoId, 'last free photo must establish the paid media panel');
  const root = initial.commerce_capabilities!;
  const photoButton = control(product(root, 'photo_unlock').callback_data);
  const header = control(root.controls.refresh);
  const nav = control(root.controls.photo_prev);
  const initialized = [photoButton, header, nav];
  assert.equal(invoices.length, 0, 'opening the gallery must not prepare checkout');

  return {service, repo, videos, invoices, storedInvoices, root, first, photoButton, header, nav, initialized, control, product, payment, press, previousPhoto};
}

test('a completed daily PHOTO callback leaves its panel intact and the fresh paid offer usable', async () => {
  const {repo, first, press, photoButton, initialized, payment, invoices} = await openPaidPhotoPanel();
  const retryBeforeReceipt = await press(first, [first]);
  assert.equal(retryBeforeReceipt.operation, 'edit_photo');
  assert.equal(retryBeforeReceipt.selected_uuid, photoId);

  const load = repo.loadCallbackToken.bind(repo);
  repo.loadCallbackToken = async (token, chatId) => {
    const row = await load(token, chatId);
    return row && token === first.callback_data ? {...row, fulfilled_daily_photo_panel:77} : row;
  };
  const replay = await press(first, [first]);
  assert.equal(replay.operation, 'noop');
  assert.equal(replay.reason, 'already_fulfilled');
  assert.equal(replay.callback_answer_text, '');
  assert.equal(replay.callback_valid, true);
  const otherPanel = await press(first, [first], 78);
  assert.equal(otherPanel.operation, 'noop');
  assert.equal(otherPanel.callback_valid, false);
  assert.equal(invoices.length, 0);
  assert.ok(payment(await press(photoButton, initialized)).url);
});

test('credit Scene Unlock freezes the same photo navigation as its Stars receipt', async t=>{
  const plans=config.MEDIA_ACTION_PLANS_JSON;
  t.after(()=>{config.MEDIA_ACTION_PLANS_JSON=plans;});
  config.MEDIA_ACTION_PLANS_JSON=plans.map(plan=>plan.feature_key==='scene_unlock'?{...plan,amount_crd:55}:plan);
  const {repo,storedInvoices,nav,header,initialized,press,control,product}=await openPaidPhotoPanel();
  const panel=await press(header,initialized);
  const scene=control(product(panel.commerce_capabilities!,'scene_unlock').callback_data);
  const selected=await press(scene,[scene,nav]);
  const capabilities=selected.commerce_capabilities!;
  const selectedSku=capabilities.selected_purchase!;
  const stars=storedInvoices.get(selectedSku.payment_options[0]!.token)!;
  const credit=product(capabilities,'scene_unlock').credit_payment!;
  const action=await repo.loadCallbackToken(credit.callback_data,1);
  const origin=action!.payload_json!.commerce_origin as Record<string,unknown>;
  const starsOrigin=stars.payload_json.commerce_origin as Record<string,unknown>;
  assert.ok(['photo','daily_photos'].includes(String(origin.surface)));
  for(const key of ['surface','user_id','source_photo','media_signature','root_text','root_entities','root_markup','photo_token']){
    assert.deepEqual(origin[key],starsOrigin[key],key);
  }
  assert.deepEqual(origin.root_markup,{inline_keyboard:[[scene],[nav]]});
  assert.equal(action!.payload_json!.target_message_id,77);
});

test('embedded credit subscription and access-only VideoPass return to the same photo with fresh access and navigation',async t=>{
  const subscriptions=config.MEDIA_SUBSCRIPTION_PLANS_JSON,actions=config.MEDIA_ACTION_PLANS_JSON;
  t.after(()=>{config.MEDIA_SUBSCRIPTION_PLANS_JSON=subscriptions;config.MEDIA_ACTION_PLANS_JSON=actions;});
  config.MEDIA_SUBSCRIPTION_PLANS_JSON=subscriptions.map(p=>({...p,amount_crd:25}));
  config.MEDIA_ACTION_PLANS_JSON=actions.map(p=>({...p,amount_crd:50}));
  const {TelegramCreditDelivery}=await import('../src/modules/commerce/telegramCreditDelivery.js');
  for(const choice of ['subscription','video_pass']){
    const {service,repo,videos,nav,header,initialized,press,control}=await openPaidPhotoPanel();
    const panel=await press(header,initialized);
    const entry=control(panel.commerce_capabilities?.controls.subscriptions);
    const open=choice==='subscription' ? await press(entry,[entry,nav]) : panel;
    let product=open.commerce_capabilities!.products.find(p=>choice==='subscription'?p.sku==='base':
      p.feature_key==='video_pass' && p.purchase_context==='access_only')!;
    const original=await repo.loadCallbackToken(product.credit_payment!.callback_data,1);
    const media=original!.payload_json!.commerce_origin as Record<string,unknown>;
    assert.equal(media.source_photo,photoId);assert.equal(media.target_message_id,77);
    if(choice==='subscription'){
      repo.loadActiveSubscriptionOfferId=async()=>open.subscription_offer_id!;
      const back=control(open.commerce_ui!.actions.back);
      const toggle=control(open.telegram_credit_ui!.catalog_toggles!.stars);
      const stars=await press(toggle,[toggle,back]);
      const crd=control(stars.telegram_credit_ui!.catalog_toggles!.crd);
      const switched=await press(crd,[crd,back]);
      product=switched.commerce_capabilities!.products.find(p=>p.sku===product.sku)!;
      const pay=product.credit_payment!.callback_data;
      const {InsufficientCreditsError}=await import('../src/web/types.js');
      repo.debitTelegramCredits=async()=>{throw new InsufficientCreditsError(25,0);};
      const failed=await service.evaluate({event_type:'callback_query.received',chat_id:1,telegram_chat_id:900,
        inbound_message_id:77,callback_data:pay,raw_update:{callback_query:{id:'short',data:pay,from:{id:900},
          message:{message_id:77,chat:{id:900},caption:'Panel',reply_markup:{inline_keyboard:[[{text:'CRD',callback_data:pay}],[back]]}}}}});
      product=failed.commerce_capabilities!.products.find(p=>p.sku===product.sku)!;
      assert.equal(failed.telegram_credit_ui?.insufficient_callback_data,product.credit_payment!.callback_data);
    }
    const credit=await repo.loadCallbackToken(product.credit_payment!.callback_data,1);
    const frozen=credit!.payload_json!;
    const origin=frozen.commerce_origin as Record<string,unknown>;
    assert.deepEqual(origin.root_markup,media.root_markup,'the catalog keyboard cannot replace the photo origin');
    const ref={purchase_id:deliveryId,payment_token:'tg_crd_test',chat_id:1,telegram_chat_id:900,target_message_id:77};
    const action=choice==='subscription'?'subscription_payment':'feature_payment';
    const transport=new TelegramCreditDelivery();
    transport.lookup=async()=>ref;
    let status='paid';
    transport.claim=async()=>({lease:'lease',projection:null,invoice:{token:ref.payment_token,chat_id:1,kind:'invoice_payload',
      scene_session_id:'scene',turn_no:3,amount_xtr:null,telegram_invoice_message_id:null,payment_source:'credits',currency:'CRD',
      status,sku:product.sku,action_kind:action,payload_json:{...frozen,action_kind:action,subscription_sku:product.sku}}});
    transport.remember=async()=>{};
    let grants=0;
    repo.activateSubscription=async()=>++grants;repo.clearActiveSubscriptionOffer=async()=>1;
    t.mock.method(videos,'activateVideoPass',async()=>++grants);
    const load=videos.passOfferContext.bind(videos);
    videos.passOfferContext=async(...args)=>({...await load(...args),subscription_active:choice==='subscription',video_pass_active:choice==='video_pass'});
    const context=videos.context.bind(videos);
    videos.context=async(...args)=>({...await context(...args),panel_photo_uuid:photoId,video_pass_active:choice==='video_pass',
      subscription_sku:choice==='subscription'?'base':null,subscription_until:choice==='subscription'?'2077-01-01T00:00:00Z':null});
    const recovery=new MediaCommerceDecisionService(repo,undefined,null,videos,undefined,localization,transport);
    for(status of ['paid','fulfilled']){
      const receipt=await recovery.evaluate({interaction_mode:'recover_credit_purchase',credit_purchase_id:ref.purchase_id});
      assert.equal(receipt.operation,choice==='subscription'?'subscription_activated':'video_pass_activated');
      assert.equal(receipt.source,'telegram');assert.equal(receipt.target_message_id,77);
      assert.equal(receipt.commerce_ui?.return_context.kind,'photo');
      assert.equal(receipt.commerce_capabilities?.context.current_uuid,photoId);
      assert.equal(receipt.commerce_capabilities?.controls.photo_prev,nav.callback_data);
      assert.ok(receipt.commerce_capabilities?.controls.photo?.callback_data);
      assert.equal(receipt.commerce_capabilities?.products.some(p=>p.feature_key==='photo_unlock'),false);
      assert.equal(receipt.telegram_credit_receipt?.purchase_id,ref.purchase_id);
    }
    assert.equal(grants,1);
  }
});

test('paid PHOTO and a scene or video checkout coexist only on the panel where they were opened', async () => {
  for (const key of ['scene_unlock', 'video_unlock']) for (const photoFirst of [true, false]) {
    const {invoices, photoButton, header, nav, initialized, control, product, payment, press, previousPhoto} = await openPaidPhotoPanel();
    let afterPhoto, afterFeature, featureButton;
    if (photoFirst) {
      afterPhoto = await press(photoButton, initialized);
      const openPhoto = payment(afterPhoto);
      const refresh = control(afterPhoto.commerce_capabilities?.controls.refresh);
      const section = await press(refresh, [openPhoto, refresh, nav]);
      assert.equal(section.commerce_capabilities?.photo_checkout_open, true);
      assert.equal(product(section.commerce_capabilities!, 'photo_unlock').payment_options?.[0]?.checkout_url, openPhoto.url);
      const hidden = await press(refresh, [refresh, nav]);
      assert.equal(hidden.commerce_capabilities?.photo_checkout_open, undefined);
      assert.equal(product(hidden.commerce_capabilities!, 'photo_unlock').payment_options, undefined);
      assert.equal(invoices.length, 1, 'changing the section must reuse the issued PHOTO quote');
      featureButton = control(product(section.commerce_capabilities!, key).callback_data);
      afterFeature = await press(featureButton, [openPhoto, featureButton, nav]);
      assert.equal(product(afterFeature.commerce_capabilities!, 'photo_unlock').payment_options?.[0]?.checkout_url, openPhoto.url);
    } else {
      const section = await press(header, initialized);
      featureButton = control(product(section.commerce_capabilities!, key).callback_data);
      afterFeature = await press(featureButton, [featureButton, photoButton, nav]);
      const nextPhoto = control(product(afterFeature.commerce_capabilities!, 'photo_unlock').callback_data);
      afterPhoto = await press(nextPhoto, [nextPhoto, payment(afterFeature), nav]);
      assert.equal(afterPhoto.commerce_capabilities?.retained_feature_purchase?.feature_key, key);
      assert.equal(afterPhoto.commerce_capabilities?.retained_feature_purchase?.payment_options[0]?.checkout_url, payment(afterFeature).url);
    }
    assert.equal(afterPhoto.commerce_capabilities?.selected_purchase?.feature_key, 'photo_unlock');
    assert.equal(afterFeature.commerce_capabilities?.selected_purchase?.feature_key, key);
    assert.equal(invoices.length, 2, 'one attempt per explicit checkout');
    const active = [payment(afterPhoto), payment(afterFeature), nav];
    const otherPanel = await press(header, [header, ...active], 78);
    assert.equal(otherPanel.operation, 'noop');
    assert.equal(otherPanel.callback_valid, false);
    assert.equal(otherPanel.commerce_capabilities, undefined);
    if (!photoFirst) {
      // Panels issued before checkout retention use this same ordinary PHOTO
      // callback shape. A visible URL alone cannot restore a neighboring offer.
      const legacy = await press(photoButton, [photoButton, payment(afterFeature)]);
      assert.equal(legacy.commerce_capabilities?.selected_purchase?.feature_key, 'photo_unlock');
      assert.equal(legacy.commerce_capabilities?.retained_feature_purchase, undefined);
    }
    const beforeNavigation = invoices.length;
    const navigated = await press(nav, active);
    assert.equal(navigated.selected_uuid, previousPhoto);
    assert.equal(navigated.commerce_capabilities?.photo_checkout_open, undefined);
    assert.equal(navigated.commerce_capabilities?.retained_feature_purchase, undefined);
    assert.equal(product(navigated.commerce_capabilities!, 'photo_unlock').payment_options, undefined);
    assert.equal(invoices.length, beforeNavigation, 'gallery navigation must not create any payment attempt');
  }
});

test('an embedded catalog Back restores only the original panel’s already open PHOTO checkout', async () => {
  const {invoices, photoButton, initialized, control, payment, product, press} = await openPaidPhotoPanel();
  const photo = await press(photoButton, initialized);
  const checkout = payment(photo);
  const header = control(photo.commerce_capabilities?.controls.refresh);
  const chat = await press(header, [header, checkout]);
  const entry = control(chat.commerce_capabilities?.controls.subscriptions);
  const catalog = await press(entry, [entry, checkout]);
  const back = control(catalog.commerce_ui?.actions.back);
  const plan = catalog.subscription_offer_items?.[0]?.payment_options[0];
  assert.ok(plan?.checkout_url);
  const beforeBack = invoices.length;
  const restored = await press(back, [back, {text:'Plan', url:plan.checkout_url}]);
  assert.equal(restored.target_message_id, 77);
  assert.equal(restored.commerce_capabilities?.photo_checkout_open, true);
  assert.equal(product(restored.commerce_capabilities!, 'photo_unlock').payment_options?.[0]?.checkout_url, checkout.url);
  assert.equal(invoices.length, beforeBack);
});

test('stale PHOTO quote terms and malformed optional rows do not prevent a fresh feature checkout', async t => {
  const {repo, storedInvoices, photoButton, header, initialized, control, product, payment, press} = await openPaidPhotoPanel();
  const first = await press(photoButton, initialized);
  const button = payment(first);
  const id = first.commerce_capabilities!.selected_purchase!.payment_options[0]!.token;
  const original = storedInvoices.get(id)!;
  for (const old of [
    {...original, amount:Number(original.amount) + 1},
    {...original, payload_json:{...original.payload_json, original_amount_xtr:Number(original.amount) + 10}},
    {...original, payload_json:{...original.payload_json, promo_key:'finished-promo'}},
    {...original, status:'paid'},
    {...original, expires_at:'2000-01-01T00:00:00Z'},
  ]) {
    storedInvoices.set(id, old);
    const result = await press(header, [header, button]);
    assert.ok(product(result.commerce_capabilities!, 'photo_unlock').callback_data);
    assert.equal(result.commerce_capabilities?.photo_checkout_open, undefined);
  }
  storedInvoices.set(id, original);
  const chat = await press(header, [header, button]);
  const feature = control(product(chat.commerce_capabilities!, 'scene_unlock').callback_data);
  const read = repo.loadStoredInvoiceTokens.bind(repo);
  t.mock.method(repo, 'loadStoredInvoiceTokens', async (ids: string[]) => {
    if (ids.includes(id)) parseStrictJsonObject([], 'media_load_stored_invoice_tokens');
    return read(ids);
  });
  const selected = await press(feature, [feature, button]);
  assert.equal(selected.commerce_capabilities?.photo_checkout_open, undefined);
  assert.equal(selected.commerce_capabilities?.selected_purchase?.feature_key, 'scene_unlock');
  assert.ok(payment(selected).url);
});

test('a real VideoPass upgrade invoice loses eligibility when its paid ChatPass changes', async t => {
  const current = setup({}, 'paid-initial-scene');
  const pass = config.MEDIA_ACTION_PLANS_JSON.find(plan => plan.feature_key === 'video_pass')!;
  const original = pass.scene_unlock_upgrade;
  pass.scene_unlock_upgrade = {amount_xtr:75, amount_rub:180, discount_percent:25};
  t.after(() => { pass.scene_unlock_upgrade = original; });
  const panel = await current.service.evaluate({interaction_mode:'video_context', chat_id:1, telegram_chat_id:900,
    scene_session_id:'scene', media_signature:'signature', current_uuid:photoId, panel_message_id:77, commerce_capabilities_version:1});
  const offer = panel.commerce_capabilities?.products.find(product =>
    product.purchase_variant === 'scene_unlock_upgrade' && product.purchase_context === 'access_and_video');
  assert.ok(offer?.callback_data);
  const selected = await click(current.service, offer.callback_data);
  const id = selected.commerce_capabilities!.selected_purchase!.payment_options[0]!.token;
  const quote = current.storedInvoices.get(id)!.payload_json;
  assert.equal(await videoInvoiceAllowed(current.videos, 1, 'scene', 'video_pass', quote), true);
  const renewed = setup({}, 'paid-renewed-scene');
  assert.equal(await videoInvoiceAllowed(renewed.videos, 1, 'scene', 'video_pass', quote), false);
});

test('video gifts redeem unlock and VideoPass without invoices, remain idempotent, and preserve paid fallback',async()=>{
  const gifted=setup({},null,'ru',{videoUnlocks:1,videoPasses:1});
  const root=await gifted.service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,
    scene_session_id:'scene',media_signature:'signature',current_uuid:photoId,panel_message_id:77,
    commerce_capabilities_version:1,ui_origin:'media_panel'});
  const unlock=root.commerce_capabilities!.products.find(product=>product.feature_key==='video_unlock')!;
  const videoPass=root.commerce_capabilities!.products.find(product=>product.feature_key==='video_pass'&&product.purchase_context==='access_only')!;
  assert.equal(unlock.gift_available,true);assert.equal(videoPass.gift_available,true);

  const unlocked=await click(gifted.service,unlock.callback_data!);
  assert.equal(unlocked.operation,'video_delivery_required');
  assert.deepEqual(gifted.gifts(),{videoUnlocks:0,videoPasses:1});assert.equal(gifted.invoices.length,0);
  await click(gifted.service,unlock.callback_data!);
  assert.deepEqual(gifted.gifts(),{videoUnlocks:0,videoPasses:1});assert.equal(gifted.invoices.length,0);

  const passGift=setup({},null,'ru',{videoPasses:1});
  const passRoot=await passGift.service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,
    scene_session_id:'scene',media_signature:'signature',current_uuid:photoId,panel_message_id:77,
    commerce_capabilities_version:1,ui_origin:'media_panel'});
  const passProduct=passRoot.commerce_capabilities!.products.find(product=>product.feature_key==='video_pass'&&product.purchase_context==='access_only')!;
  const activated=await click(passGift.service,passProduct.callback_data!);
  assert.equal(activated.operation,'video_pass_activated');
  assert.deepEqual(passGift.gifts(),{videoUnlocks:0,videoPasses:0});assert.equal(passGift.invoices.length,0);
  await click(passGift.service,passProduct.callback_data!);
  assert.deepEqual(passGift.gifts(),{videoUnlocks:0,videoPasses:0});

  const paid=setup();
  const paidRoot=await paid.service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,
    scene_session_id:'scene',media_signature:'signature',current_uuid:photoId,panel_message_id:77,
    commerce_capabilities_version:1,ui_origin:'media_panel'});
  const paidUnlock=paidRoot.commerce_capabilities!.products.find(product=>product.feature_key==='video_unlock')!;
  const payment=await click(paid.service,paidUnlock.callback_data!);
  assert.equal(payment.operation,'video_ui_ready');assert.ok(paid.invoices.length>0);
});
test('no matching video hides animate, Full and pass suppress the extra commercial offer',async()=>{
  for(const override of [{video:null},{delivery},{full_active:true},{video_pass_active:true}]){
    const {service,tokens}=setup(override);const result=await service.evaluate({interaction_mode:'video_context',chat_id:1,scene_session_id:'scene',panel_message_id:77});
    if('video'in override) assert.equal(result.video?.animate_callback_data,undefined);
    if('full_active' in override)assert.equal(result.commerce_ui?.actions.scene,undefined);
    else {
      assert.ok(result.commerce_ui?.actions.scene,'scene commerce remains available when at least one independent product exists');
      assert.equal(tokens.get(result.commerce_ui.actions.scene!)?.action_kind,'commerce_scene');
    }
    if(override.video===null)assert.equal(result.commerce_ui?.actions.video,undefined);
    if(override.video===null||override.delivery||override.full_active||override.video_pass_active){
      assert.equal(result.commerce_ui?.products.some(product=>product.feature_key==='video_unlock'||product.feature_key==='video_pass'),false);
    }
  }
  // A historical receipt no longer blocks the next compatible clip of the same panel.
  const historical=setup({panel_delivered:true});
  const next=await historical.service.evaluate({interaction_mode:'video_context',chat_id:1,scene_session_id:'scene',panel_message_id:77});
  assert.ok(next.video?.animate_callback_data);
});

test('a delivered video keeps the next clip purchasable while pending statuses do not',async()=>{
  const open=(state:ReturnType<typeof setup>)=>state.service.evaluate({interaction_mode:'video_context' as const,chat_id:1,
    telegram_chat_id:900,scene_session_id:'scene',media_signature:'signature',current_uuid:photoId,panel_message_id:77,
    commerce_capabilities_version:1 as const,ui_origin:'media_panel'});
  const products=async(state:ReturnType<typeof setup>)=>{
    const result=await open(state);
    return result.commerce_capabilities?.products.map(product=>[product.feature_key,product.purchase_context])??[];
  };
  for(const state of [setup({panel_delivered:true}),
    setup({panel_delivered:true,delivery:{...delivery,status:'delivered',telegram_message_id:77}})]){
    const offered=await products(state);
    assert.ok(offered.some(([feature,context])=>feature==='video_unlock'&&context==='access_and_video'),
      'a delivered first clip leaves the next video unlock on sale');
    assert.ok(offered.some(([feature,context])=>feature==='video_pass'&&context==='access_and_video'),
      'a delivered first clip leaves the paired VideoPass on sale');
    assert.ok(offered.some(([feature,context])=>feature==='video_pass'&&context==='access_only'));
  }
  for(const status of ['queued','sending','failed','uncertain'] as const){
    const offered=await products(setup({panel_delivered:true,delivery:{...delivery,status}}));
    assert.equal(offered.some(([feature])=>feature==='video_unlock'||feature==='video_pass'),false,
      status+' delivery must not offer another clip');
  }
  for(const override of [{panel_delivered:true,video:null},{panel_delivered:true,full_active:true,subscription_sku:'full'},
    {panel_delivered:true,video_pass_active:true}]){
    const offered=await products(setup(override));
    assert.equal(offered.some(([feature])=>feature==='video_unlock'||feature==='video_pass'),false,
      'no compatible clip or active access suppresses the video purchase');
  }
});
test('entitled click freezes video and original panel into a delivery without invoices',async()=>{
  const {service,requests,invoices}=setup({full_active:true});
  const prepared=await service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,scene_session_id:'scene',media_signature:'signature',panel_message_id:77});
  const result=await service.evaluate({event_type:'callback_query.received',interaction_mode:'callback',chat_id:1,telegram_chat_id:900,callback_data:prepared.video!.animate_callback_data!});
  assert.equal(result.operation,'video_delivery_required');assert.equal(result.target_message_id,77);assert.equal(invoices.length,0);
  assert.equal((requests[0] as {video_id:string}).video_id,videoId);
  assert.equal((requests[0] as {media_signature:string}).media_signature,'signature');
});
test('claims are required before exposing signed URL; duplicate claims do not send',async()=>{
  const {service}=setup();
  const first=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:deliveryId});
  assert.equal(first.operation,'video_delivery_claimed');assert.ok(first.claim_token);assert.equal(first.target_message_id,77);assert.ok(first.video_url);
  const second=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:deliveryId});
  assert.equal(second.operation,'noop');assert.equal(second.video_url,undefined);
});
test('success returns latest persisted panel; ambiguous failure is never made retryable implicitly',async()=>{
  const enabled=config.SBP_ENABLED;config.SBP_ENABLED=true;
  try {
    const {service,requests}=setup();
    const success=await service.evaluate({interaction_mode:'finalize_video_delivery',delivery_id:deliveryId,claim_token:deliveryId,delivery_success:true,sent_message_id:100});
    assert.equal(success.delivered,true);
    const keyboard=(success.reply_markup as {inline_keyboard:Array<Array<{text:string;callback_data:string}>>}).inline_keyboard;
    assert.deepEqual(keyboard[0],[{text:'Next',callback_data:'photo_next'}]);
    assert.deepEqual(keyboard[1]?.map(button=>button.text),['video']);
    assert.match(keyboard[1]![0]!.callback_data,/^btn_/);
    assert.equal(success.video_control_tokens?.includes(keyboard[1]![0]!.callback_data),false);
    assert.ok(success.video_payment_urls?.includes('https://gateway.example/v1/pay/sbp/pay_v_fixture_u%3Asbp'));
    const failure=await service.evaluate({interaction_mode:'finalize_video_delivery',delivery_id:deliveryId,claim_token:deliveryId,delivery_success:false});
    assert.equal(failure.reason,'video_delivery_uncertain');assert.equal((requests.at(-1) as unknown[])[3],false);
  } finally {config.SBP_ENABLED=enabled;}
});
test('confirmed navigation survives financial TTL; claim, foreign owner and wrong panel cannot view media',async()=>{
  const {service,tokens}=setup();
  const claimed=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:deliveryId,chat_id:1});
  const token=claimed.video_panel_video_callback_data!;
  const click=(telegram_chat_id=900,inbound_message_id=77)=>service.evaluate({interaction_mode:'callback',
    event_type:'callback_query.received',chat_id:1,telegram_chat_id,inbound_message_id,callback_data:token});
  assert.ok(tokens.get(token)?.expires_at);
  assert.equal((await click()).operation,'noop');
  await service.evaluate({interaction_mode:'finalize_video_delivery',delivery_id:deliveryId,claim_token:deliveryId,delivery_success:true,sent_message_id:77,chat_id:1});
  assert.equal(tokens.get(token)?.expires_at,null);
  assert.equal((await click(901)).operation,'noop');
  assert.equal((await click(900,78)).operation,'noop');
  const video=await click();
  assert.equal(video.operation,'video_panel_media_ready');assert.equal(video.panel_media_kind,'video');
  assert.deepEqual(video.panel_navigation_row?.map(button=>button.callback_data),
    [claimed.video_panel_requested_callback_data,token,claimed.video_panel_requested_callback_data]);
});
test('failed paid delivery retries without another checkout',async()=>{
  const {service,invoices}=setup({full_active:true});
  const prepare={interaction_mode:'video_context' as const,chat_id:1,telegram_chat_id:900,scene_session_id:'scene',media_signature:'signature',panel_message_id:77};
  const prepared=await service.evaluate(prepare);
  const token=prepared.video!.animate_callback_data!;
  const first=await click(service,token);
  assert.equal(first.operation,'video_delivery_required');assert.equal(first.delivery_id,deliveryId);
  const claim=await service.evaluate({interaction_mode:'claim_video_delivery',delivery_id:deliveryId});
  await service.evaluate({interaction_mode:'finalize_video_delivery',delivery_id:deliveryId,claim_token:claim.claim_token,
    delivery_success:false,retryable:true,delivery_error:'telegram_rejected_400'});
  const retry=await click(service,token);
  assert.equal(retry.operation,'video_delivery_required');assert.equal(retry.delivery_id,deliveryId);
  assert.equal(invoices.length,0);
  // While that delivery is unfinished the panel does not offer a second request.
  const root=await service.evaluate(prepare);
  assert.equal(root.video?.animate_callback_data,undefined);
});
test('active Full subscription retains its terms and end date without another upgrade',async()=>{
  const {service,invoices}=setup({full_active:true,subscription_sku:'full',subscription_until:'2099-01-01T00:00:00Z'});
  const result=await service.evaluate({interaction_mode:'subscription_offer',chat_id:1,idempotency_key:'offer'});
  assert.equal(result.operation,'subscription_offer_ready');assert.equal(result.subscription_tier,'full');assert.match(result.text!,/2099-01-01/);assert.match(result.text!,/диалоги/i);assert.equal(invoices.length,0);
});
test('animate checkout snapshots the selected video; reveal replaces only known video controls',async()=>{
  const {service,invoices}=setup();
  const prepared=await service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,scene_session_id:'scene',media_signature:'signature',panel_message_id:77});
  const markup={inline_keyboard:[[{text:'Next',callback_data:'photo_next'}],[{text:'Video access',callback_data:prepared.video!.chat_offer_callback_data}],[{text:'Animate',callback_data:prepared.video!.animate_callback_data}]]};
  const result=await service.evaluate({event_type:'callback_query.received',chat_id:1,callback_data:prepared.video!.animate_callback_data!,raw_update:{callback_query:{message:{reply_markup:markup}}}});
  assert.deepEqual(result.commerce_ui?.products.map(p=>p.feature_key),
    ['scene_unlock','video_unlock','video_pass','base','base','full']);
  assert.equal(invoices.length,1,'the existing direct one-time video checkout remains the only eager exception');
  const beforeSelected=invoices.length;
  const payment=await click(service,result.commerce_ui!.products.find(product=>product.feature_key==='video_unlock')!.callback_data!);
  assert.equal(payment.commerce_ui?.step,'payment');assert.equal(payment.commerce_ui?.payment_origin_step,'video');
  assert.equal(payment.commerce_ui?.payment_options?.length,1);
  const snapshot=(invoices[0] as {payload_json:Record<string,unknown>}).payload_json;
  assert.equal(snapshot.video_id,videoId);assert.equal(snapshot.photo_message_id,77);assert.equal(snapshot.telegram_chat_id,900);
  const back=await click(service,payment.commerce_ui!.actions.back!);
  assert.deepEqual(back.commerce_ui?.products.map(p=>p.feature_key),
    ['scene_unlock','video_unlock','video_pass','base','base','full']);assert.ok(invoices.length>=beforeSelected);
  const pass=await click(service,back.commerce_ui!.products.find(product=>product.feature_key==='video_pass')!.callback_data!);
  assert.equal(pass.commerce_ui?.payment_origin_step,'video');assert.equal(pass.commerce_ui?.payment_options?.[0]?.feature_key,'video_pass');
});
test('pose fallback freezes scene and selected video signatures separately',async()=>{
  const sourcePhoto='22222222-2222-4222-8222-222222222222';
  const fallback={...context.video!,media_signature:'scene_close_standing_dress_front',source_photo_uuid:sourcePhoto};
  const {service,invoices}=setup({video:fallback});
  const prepared=await service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,scene_session_id:'scene',
    media_signature:'scene_close_sitting_dress_front',panel_message_id:77});
  assert.ok(prepared.video?.animate_callback_data);
  await service.evaluate({event_type:'callback_query.received',chat_id:1,callback_data:prepared.video!.animate_callback_data!});
  const snapshot=(invoices[0] as {payload_json:Record<string,unknown>}).payload_json;
  assert.equal(snapshot.media_signature,'scene_close_sitting_dress_front');
  assert.equal(snapshot.video_media_signature,'scene_close_standing_dress_front');
  assert.equal(snapshot.video_id,videoId);assert.equal(snapshot.source_photo_uuid,sourcePhoto);
});
test('active Base uses nominal configured SKU and keeps existing subscription conditions',async()=>{
  const {service,invoices}=setup({subscription_sku:'base_long',subscription_until:'2099-01-01T00:00:00Z'});
  const result=await service.evaluate({interaction_mode:'subscription_offer',chat_id:1,idempotency_key:'offer'});
  assert.match(result.text!,/Диалоги и фотографии/);assert.match(result.text!,/2099-01-01/);
  assert.equal(invoices.length,1);
  const invoice=invoices[0] as {amount:number;payload_json:Record<string,unknown>};
  assert.equal(invoice.amount,299);assert.equal(invoice.payload_json.upgrade_base_sku,'base_long');assert.equal(invoice.payload_json.subscription_change,'upgrade');assert.equal(invoice.payload_json.subscription_days,30);
});
test('stale photo callback cannot mint a payment for the previous photo',async()=>{
  const {service,invoices}=setup({panel_media_signature:'new-signature'});
  const prepared=await service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,scene_session_id:'scene',media_signature:'old-signature',panel_message_id:77});
  const result=await service.evaluate({event_type:'callback_query.received',chat_id:1,callback_data:prepared.video!.animate_callback_data!});
  assert.equal(result.reason,'commerce_screen_stale');assert.equal(invoices.length,0);
});
test('Telegram upgrade with no positive Stars price has no payable invoice',()=>{
  const enabled=config.SBP_ENABLED;config.SBP_ENABLED=true;
  try {return withLocalization(()=>{const rows=buildSubscriptionPaymentInputs({chat_id:1,idempotency_key:'rub-only',subscription_offer_reason:'subscription_command',turn_limit:20,
    turns_today:2,turn_limit_reset_text:'midnight',sort_order:1,plan:{...plan,amount_xtr:0,amount_rub:99,sku:'full',days:30,tier:'full',subscription_change:'upgrade',upgrade_base_sku:'base'}});
    assert.deepEqual(rows,[]);assert.deepEqual(getPaymentPrices({amount_xtr:0,amount_rub:99}),[]);
    assert.deepEqual(getPaymentPrices({amount_xtr:0,amount_rub:0}),[],'zero-price providers are not fabricated');
  });} finally {config.SBP_ENABLED=enabled;}
});
test('standalone VideoPass reveal retains the animate callback',async()=>{
  const {service,invoices}=setup();const prepared=await service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,scene_session_id:'scene',media_signature:'signature',panel_message_id:77});
  const markup={inline_keyboard:[[{text:'Animate',callback_data:prepared.video!.animate_callback_data}],[{text:'Pass',callback_data:prepared.video!.chat_offer_callback_data}]]};
  const result=await service.evaluate({event_type:'callback_query.received',chat_id:1,callback_data:prepared.video!.chat_offer_callback_data!,raw_update:{callback_query:{message:{reply_markup:markup}}}});
  assert.equal(result.commerce_ui?.step,'scene');assert.deepEqual(result.commerce_ui?.products.map(p=>p.feature_key),
    ['scene_unlock','video_unlock','video_pass','base','base','full']);
  const subscriptions=result.commerce_ui!.products.filter(p=>p.subscription_tier);
  assert.deepEqual(subscriptions.map(p=>[p.sku,p.subscription_tier,p.duration_days]),[['base','base',7],['base_long','base',60],['full','full',30]]);
  assert.deepEqual(subscriptions[0]?.prices?.map(p=>[p.source,p.amount,p.original_amount]),[['stars',100,100]]);
  assert.equal(invoices.length,0,'catalog lookup must not prepare invoice attempts');
  const chatPass=await click(service,result.commerce_ui!.products.find(product=>product.feature_key==='scene_unlock')!.callback_data!);
  assert.equal(chatPass.commerce_ui?.payment_origin_step,'scene');
  const back=await click(service,result.commerce_ui!.actions.back!);
  assert.ok(back.commerce_ui?.actions.video);assert.ok(back.commerce_ui?.actions.scene);
});

test('scene subscription catalog reuses promotions, A/B overrides and active Base upgrade rules without invoices',async(t)=>{
  const oldPromos=config.MEDIA_PROMOTIONS_JSON,oldExperiments=config.EXPERIMENTS;
  t.after(()=>{config.MEDIA_PROMOTIONS_JSON=oldPromos;config.EXPERIMENTS=oldExperiments;});
  config.MEDIA_PROMOTIONS_JSON=[{promo_key:'catalog-sale',starts_at:'2000-01-01T00:00:00Z',ends_at:'2099-01-01T00:00:00Z',
    items:[{sku:'base',promo_amount_xtr:75,promo_amount_rub:175}]}];
  config.EXPERIMENTS=[{key:'subscription_offer',version:'catalog-test',assignment_key:'subscription_offer|2000-01-01T00:00:00Z',
    starts_at:'2000-01-01T00:00:00Z',ends_at:'2099-01-01T00:00:00Z',distribution:{only:1},
    variants:{only:{plans:[{sku:'base_long',enabled:false}]}}}];
  const fresh=setup();
  const panel=await fresh.service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,scene_session_id:'scene',panel_message_id:77});
  const catalog=await click(fresh.service,panel.commerce_ui!.actions.scene!);
  const subscriptions=catalog.commerce_ui!.products.filter(product=>product.subscription_tier);
  assert.deepEqual(subscriptions.map(product=>product.sku),['base','full']);
  assert.deepEqual(subscriptions[0]?.prices?.map(price=>[price.source,price.amount,price.original_amount]),[['stars',75,100]]);
  assert.equal(subscriptions[0]?.promo_key,'catalog-sale');assert.equal(subscriptions[0]?.callback_data,undefined);assert.equal(fresh.invoices.length,0);

  const active=setup({subscription_sku:'base_long',subscription_until:'2099-01-01T00:00:00Z'});
  const activePanel=await active.service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,scene_session_id:'scene',panel_message_id:77});
  const activeCatalog=await click(active.service,activePanel.commerce_ui!.actions.scene!);
  const upgrade=activeCatalog.commerce_ui!.products.filter(product=>product.subscription_tier);
  assert.deepEqual(upgrade.map(product=>product.sku),['full']);
  assert.deepEqual([upgrade[0]?.subscription_change,upgrade[0]?.upgrade_base_sku],['upgrade','base_long']);
  assert.equal(active.invoices.length,0);
});

test('scene subscription entry prepares the existing offer and returns through an authorized scene callback',async()=>{
  const opened=setup();
  const panel=await opened.service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,
    scene_session_id:'scene',panel_message_id:77,panel_text:'Original panel'});
  const scene=await click(opened.service,panel.commerce_ui!.actions.scene!);
  const entry=scene.commerce_ui!.actions.subscriptions!;
  assert.equal(opened.tokens.get(entry)?.action_kind,'commerce_subscriptions');
  assert.equal(opened.invoices.length,0);

  const menu=await click(opened.service,entry);
  assert.equal(menu.operation,'subscription_offer_ready');assert.equal(menu.source,'commerce_subscriptions');
  assert.equal(menu.target_message_id,77);assert.equal(menu.panel_text,'Original panel');
  assert.deepEqual(menu.subscription_offer_items?.map(item=>item.sku),['base','base_long','full']);
  assert.ok(menu.commerce_ui?.actions.back);assert.equal(opened.tokens.get(menu.commerce_ui!.actions.back!)?.action_kind,'commerce_back');
  assert.equal(opened.invoices.length,3);
  const back=await click(opened.service,menu.commerce_ui!.actions.back!);
  assert.equal(back.commerce_ui?.step,'root');assert.ok(back.commerce_ui?.actions.video);assert.ok(back.commerce_ui?.actions.scene);

  const upgradeOnly=setup({video:null,subscription_sku:'base_long',subscription_until:'2099-01-01T00:00:00Z'});
  const upgradePanel=await upgradeOnly.service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,
    scene_session_id:'scene',panel_message_id:77});
  assert.ok(upgradePanel.commerce_ui?.actions.scene,'subscription-only catalog must remain reachable');
  const upgradeScene=await click(upgradeOnly.service,upgradePanel.commerce_ui!.actions.scene!);
  assert.deepEqual(upgradeScene.commerce_ui?.products.filter(product=>product.subscription_tier).map(product=>product.sku),['full']);
  assert.ok(upgradeScene.commerce_ui?.actions.subscriptions);assert.equal(upgradeOnly.invoices.length,0);
});

test('capabilities v1 keeps subscription choices and scene context separate',async()=>{
  const active=setup();
  const scene=await active.service.evaluate({interaction_mode:'subscription_offer',subscription_offer_reason:'subscription_command',
    idempotency_key:'cap-scene',chat_id:1,telegram_chat_id:900,scene_session_id:'scene',commerce_capabilities_version:1,ui_origin:'active_chat'});
  assert.equal(scene.commerce_capabilities?.context.kind,'subscription');
  assert.equal(scene.commerce_capabilities?.context.scene_session_id,'scene');
  assert.ok(scene.commerce_capabilities?.controls.subscriptions);
  assert.deepEqual(scene.commerce_capabilities?.products.filter(product=>product.subscription_tier).map(product=>product.sku),
    ['base','base_long','full']);
  assert.ok(scene.commerce_capabilities?.products.filter(product=>product.subscription_tier).every(product=>product.callback_data));

  const global=setup();
  const noScene=await global.service.evaluate({interaction_mode:'subscription_offer',subscription_offer_reason:'subscription_command',
    idempotency_key:'cap-global',chat_id:1,telegram_chat_id:900,commerce_capabilities_version:1,ui_origin:'global_menu'});
  assert.equal(noScene.commerce_capabilities?.context.scene_session_id,null);
  assert.equal(noScene.commerce_capabilities?.products.some(product=>product.feature_key==='scene_unlock'||product.feature_key==='video_pass'),false);
  assert.ok(noScene.commerce_capabilities?.products.some(product=>product.subscription_tier));
});

test('scene action from a capabilities subscription keeps chat intent and origin',async()=>{
  const active=setup();
  const offer=await active.service.evaluate({interaction_mode:'subscription_offer',subscription_offer_reason:'subscription_command',
    idempotency_key:'chat-intent',chat_id:1,telegram_chat_id:900,scene_session_id:'scene',
    commerce_capabilities_version:1,ui_origin:'active_chat'});
  assert.equal(offer.commerce_capabilities?.context.kind,'subscription');
  const sceneToken=offer.commerce_ui?.actions.scene;
  assert.ok(sceneToken,'scene action must be available from the active-chat subscription menu');
  const chat=await click(active.service,sceneToken);
  assert.equal(chat.operation,'video_ui_ready');
  assert.equal(chat.ui_intent,'chat');
  assert.equal(chat.commerce_ui?.step,'scene');
  assert.ok(chat.commerce_ui?.products.some(product=>product.feature_key==='scene_unlock'));
  assert.ok(chat.commerce_ui?.products.some(product=>product.feature_key==='video_pass'));
  assert.equal(chat.commerce_capabilities?.context.kind,'subscription');
  assert.equal(chat.commerce_capabilities?.context.origin,'active_chat');
  assert.deepEqual(chat.commerce_capabilities?.products
    .filter(product=>product.feature_key==='scene_unlock'||product.feature_key==='video_pass')
    .map(product=>product.feature_key),['scene_unlock','video_pass']);
});

test('scene offer uses separate upgrade prices, original amount and server-selected variant',async(t)=>{
  const pass=config.MEDIA_ACTION_PLANS_JSON.find(item=>item.feature_key==='video_pass')!;
  const old=pass.scene_unlock_upgrade;
  const oldPromos=config.MEDIA_PROMOTIONS_JSON;
  const oldSbp=config.SBP_ENABLED;
  config.SBP_ENABLED=true;
  t.after(()=>{pass.scene_unlock_upgrade=old;config.MEDIA_PROMOTIONS_JSON=oldPromos;config.SBP_ENABLED=oldSbp;});
  config.MEDIA_PROMOTIONS_JSON=[{promo_key:'test-pass',starts_at:'2000-01-01T00:00:00Z',ends_at:'2099-01-01T00:00:00Z',
    items:[{sku:pass.sku,promo_amount_xtr:10,promo_amount_rub:20}]}];
  pass.scene_unlock_upgrade={amount_xtr:101,amount_rub:227,discount_percent:50};
  const upgraded=setup({},'paid-scene');
  const open={interaction_mode:'video_context' as const,chat_id:1,telegram_chat_id:900,scene_session_id:'scene',media_signature:'signature',panel_message_id:77,current_uuid:photoId};
  const visible=await upgraded.service.evaluate(open);
  assert.ok(visible.commerce_ui?.actions.scene);
  const response=await upgraded.service.evaluate({event_type:'callback_query.received',chat_id:1,callback_data:visible.video!.chat_offer_callback_data!});
  const passProduct=response.commerce_ui!.products.find(p=>p.feature_key==='video_pass')!;
  assert.equal(passProduct.duration_days,7);assert.deepEqual([passProduct.amount,passProduct.currency],[51,'XTR']);
  assert.deepEqual(passProduct.prices?.map(p=>[p.source,p.amount,p.original_amount,p.currency,p.discount_percent]),
    [['stars',51,101,'XTR',50]]);
  assert.equal(upgraded.invoices.length,0,'root prices do not create invoice attempts');
  upgraded.setLanguage('en');
  const selectedMarkup={inline_keyboard:[[{text:'Legacy URL',url:'https://legacy.example/checkout'}],
    [{text:'Selected',callback_data:passProduct.callback_data}]]};
  const selected=await upgraded.service.evaluate({event_type:'callback_query.received',chat_id:1,telegram_chat_id:900,
    inbound_message_id:77,callback_data:passProduct.callback_data!,raw_update:{callback_query:{from:{id:900},
      message:{message_id:77,reply_markup:selectedMarkup}}}});
  assert.equal(selected.language,'en');
  assert.equal(selected.commerce_ui?.payment_origin_step,'scene');
  assert.deepEqual(selected.commerce_ui?.return_context.reply_markup,selectedMarkup);
  assert.equal(selected.commerce_ui?.products.find(product=>product.feature_key==='video_pass')?.callback_data,passProduct.callback_data);
  for(const product of selected.commerce_ui?.products??[]){
    if(product.callback_data&&product.callback_data!==passProduct.callback_data)assert.ok(upgraded.tokens.has(product.callback_data));
  }
  assert.deepEqual(selected.commerce_ui?.products[0]?.prices,passProduct.prices);
  assert.deepEqual([selected.commerce_ui?.products[0]?.amount,selected.commerce_ui?.products[0]?.currency],[51,'XTR']);
  assert.deepEqual(selected.commerce_ui?.payment_options?.map(p=>p.source),['stars']);
  const option=selected.commerce_ui?.payment_options?.[0];
  assert.deepEqual([option?.amount,option?.original_amount,option?.discount_percent],[51,101,50]);
  const invoice=(upgraded.invoices as Array<{token:string,payload_json:Record<string,unknown>}>).find(row=>row.token===option!.token)!.payload_json;
  assert.deepEqual([invoice.purchase_variant,invoice.original_amount,invoice.final_amount,invoice.currency,invoice.discount_percent,invoice.paid_scene_unlock_token,invoice.user_id,invoice.video_id,invoice.pass_only,invoice.promo_key],
    ['scene_unlock_upgrade',101,51,'XTR',50,'paid-scene','owner',null,true,null]);
  const back=await click(upgraded.service,selected.commerce_ui!.actions.back!);
  assert.deepEqual(back.commerce_ui?.products.find(p=>p.feature_key==='video_pass')?.prices,passProduct.prices);
  assert.equal(back.scene_session_id,'scene');
  const concrete=await upgraded.service.evaluate({event_type:'callback_query.received',chat_id:1,callback_data:visible.video!.animate_callback_data!});
  await click(upgraded.service,concrete.commerce_ui!.products.find(p=>p.feature_key==='video_pass')!.callback_data!);
  const both=upgraded.invoices as Array<{token:string,payload_json:Record<string,unknown>}>;
  assert.equal(both.filter(row=>row.payload_json.feature_key==='video_pass'&&row.payload_json.video_id===videoId).length,1);
  assert.equal(new Set(both.map(row=>row.token)).size,both.length);
  const products=await upgraded.service.webProductPlans(1);
  assert.deepEqual(products.filter(p=>p.feature_key==='video_pass').map(p=>[p.amount_rub,p.original_amount_rub,p.purchase_variant]),[[114,227,'scene_unlock_upgrade']]);
  assert.equal(products.some(p=>p.feature_key==='scene_unlock'),false);
  assert.equal((await upgraded.service.webProductPlans(null)).some(p=>p.feature_key==='video_pass'),false);
  assert.deepEqual((await setup().service.webProductPlans(1)).filter(p=>p.feature_key==='video_pass').map(p=>[p.amount_xtr,p.purchase_variant]),[[10,'standard']]);
  delete pass.scene_unlock_upgrade;
  assert.deepEqual((await upgraded.service.webProductPlans(1)).filter(p=>p.feature_key==='video_pass').map(p=>[p.amount_xtr,p.purchase_variant]),[[10,'standard']]);
});

test('subscription command and daily paywall independently keep Scene Unlock and gate VideoPass by available media',async()=>{
  for(const reason of ['subscription_command','daily_turn_limit'] as const){
    for(const available of [true,false]){
      const {service}=setup(available ? {} : {video:null});
      const menu=await service.evaluate({interaction_mode:'subscription_offer',subscription_offer_reason:reason,
        idempotency_key:'menu-'+reason,chat_id:1,scene_session_id:'scene',telegram_chat_id:900});
      assert.equal(menu.operation,'subscription_offer_ready');
      assert.ok(menu.token_rows?.some(item=>item.action_kind==='free_scene_unlock'));
      assert.ok(menu.commerce_ui?.actions.scene);
      assert.ok(menu.subscription_offer_items?.some(item=>item.payment_kind==='subscription'));
      assert.ok(menu.commerce_ui?.products.some(p=>p.feature_key==='base'));
      const reveal=await service.evaluate({interaction_mode:'callback',event_type:'callback_query.received',chat_id:1,
        callback_data:menu.video!.chat_offer_callback_data!,inbound_message_id:91});
      assert.equal(reveal.target_message_id,91);assert.equal(reveal.commerce_ui?.step,'scene');
      assert.deepEqual(reveal.commerce_ui?.products.map(p=>p.feature_key),available
        ? ['scene_unlock','video_pass','base','base','full']
        : ['scene_unlock','base','base','full']);
    }
  }
});

test('Web chat with Base can still buy a VideoPass; active subscriptions remove redundant Scene Unlock',async()=>{
  const base=await setup({subscription_sku:'base',subscription_until:'2099-01-01T00:00:00Z'}).service.webProductPlans(1);
  assert.equal(base.some(p=>p.feature_key==='scene_unlock'),false);assert.ok(base.some(p=>p.feature_key==='video_pass'));
  const full=await setup({subscription_sku:'full',subscription_until:'2099-01-01T00:00:00Z',full_active:true}).service.webProductPlans(1);
  assert.equal(full.some(p=>p.feature_key==='video_pass'||p.feature_key==='scene_unlock'),false);
});

test('Telegram photo checkout preserves the selected photo and a single Stars quote in RU, EN and AR',async(t)=>{
  const oldSbp=config.SBP_ENABLED,oldUrl=config.GATEWAY_PUBLIC_URL;
  config.SBP_ENABLED=true;config.GATEWAY_PUBLIC_URL='https://merchant.invalid';
  t.after(()=>{config.SBP_ENABLED=oldSbp;config.GATEWAY_PUBLIC_URL=oldUrl;});
  for(const language of ['ru','en','ar'] as const){
    const {service,tokens,invoices}=setup({},null,language);
    const row=(token:string,action_kind:string,payload_json:Record<string,unknown>):InteractionTokenRow=>({
      token,action_kind,payload_json,kind:'button_callback',chat_id:1,scene_session_id:'scene',turn_no:2,status:'active',expires_at:null,
    });
    const photo=row('original','free_photo_unlock',{photo_sku:'photo',media_signature:'signature',target_message_id:77,current_uuid:photoId,
      base_price_xtr:100,requested_action:'photo_regen'});
    const open=row('select','commerce_photo_pay',{surface:'daily_photos',user_id:'owner',telegram_chat_id:900,target_message_id:77,
      media_signature:'signature',source_photo:photoId,photo_token:photo.token});
    tokens.set(photo.token,photo);tokens.set(open.token,open);
    const payment=await click(service,open.token);
    assert.equal(payment.commerce_ui?.step,'payment');
    assert.equal(payment.commerce_ui?.payment_origin_step,undefined);
    const options=payment.commerce_ui!.payment_options!;
    assert.deepEqual(options.map(o=>o.source),['stars']);
    assert.equal(invoices.length,1);
    assert.deepEqual(payment.commerce_ui!.products[0]!.prices?.slice().sort((a,b)=>a.source.localeCompare(b.source)).map(p=>[p.source,p.amount,p.currency]),
      [['stars',100,'XTR']]);
    for(const opt of options){
      const snapshot=(invoices as Array<{token:string,payload_json:Record<string,unknown>}>).find(row=>row.token===opt.token)!.payload_json;
      assert.equal(snapshot.current_uuid,photoId);assert.equal(snapshot.target_message_id,77);assert.equal(snapshot.scene_session_id,'scene');
      assert.equal(snapshot.idempotency_key,'photo-unlock-click:'+photo.token);
      assert.equal(opt.amount,100);
    }
  }
});

test('Telegram root and payment keep Stars with or without SBP configuration or RUB quotes',async(t)=>{
  const oldSbp=config.SBP_ENABLED,oldPlans=config.MEDIA_ACTION_PLANS_JSON;
  t.after(()=>{config.SBP_ENABLED=oldSbp;config.MEDIA_ACTION_PLANS_JSON=oldPlans;});
  for(const unavailable of ['enabled-with-rub','disabled','missing-rub'] as const){
    config.SBP_ENABLED=unavailable!=='disabled';
    config.MEDIA_ACTION_PLANS_JSON=oldPlans.map(plan=>({...plan,
      ...(unavailable==='missing-rub'?{amount_rub:null}:{}),
    }));
    for(const language of ['ru','en'] as const){
      const {service,invoices}=setup({},null,language);
      const panel=await service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,
        scene_session_id:'scene',media_signature:'signature',panel_message_id:77,current_uuid:photoId});
      const offer=await click(service,panel.video!.chat_offer_callback_data!);
      assert.ok(offer.commerce_ui!.products.length>0);
      for(const product of offer.commerce_ui!.products.filter(product=>!product.subscription_tier)){
        assert.deepEqual(product.prices?.map(p=>p.source),['stars']);
        assert.equal(product.currency,'XTR');
      }
      const subscriptionSources=offer.commerce_ui!.products.find(product=>product.subscription_tier)?.prices?.map(p=>p.source);
      assert.deepEqual(subscriptionSources,['stars']);
      assert.equal(invoices.length,0);
      const product=offer.commerce_ui!.products.find(p=>p.feature_key==='video_pass')!;
      const payment=await click(service,product.callback_data!);
      assert.deepEqual(payment.commerce_ui?.payment_options?.map(p=>p.source),['stars']);
      const amounts=(prices:typeof product.prices)=>prices?.map(p=>[p.source,p.amount,p.original_amount,p.currency,p.discount_percent??0]);
      assert.deepEqual(amounts(payment.commerce_ui?.products[0]?.prices),amounts(product.prices));
    }
  }
});

test('Telegram CRD actions freeze per-product owner and clip quotes in all languages and preserve the open offer on insufficient balance', async t=>{
  const original=config.MEDIA_ACTION_PLANS_JSON;
  const origin=config.WEB_PUBLIC_ORIGIN;
  t.after(()=>{config.MEDIA_ACTION_PLANS_JSON=original;config.WEB_PUBLIC_ORIGIN=origin;});
  config.WEB_PUBLIC_ORIGIN='https://web.example.test';
  config.MEDIA_ACTION_PLANS_JSON=original.map(plan=>({...plan,amount_crd:53}));
  const {InsufficientCreditsError}=await import('../src/web/types.js');
  for(const language of ['ru','en','ar'] as const){
    const {service,repo,tokens,invoices}=setup({},null,language);
    let attempts=0;
    repo.debitTelegramCredits=async()=>{attempts++;throw new InsufficientCreditsError(53,3);};
    const panel=await service.evaluate({interaction_mode:'video_context',chat_id:1,telegram_chat_id:900,
      scene_session_id:'scene',panel_message_id:77,current_uuid:photoId,media_signature:'signature',commerce_capabilities_version:1});
    const products=panel.commerce_capabilities!.products.filter(p=>['scene_unlock','video_pass','video_unlock'].includes(p.feature_key));
    assert.equal(products.length,4);
    for(const product of products){
      const credit=product.credit_payment!;
      assert.deepEqual([credit.source,credit.amount,credit.currency],['crd',53,'CRD']);
      const action=tokens.get(credit.callback_data)!;
      assert.equal(action.action_kind,'commerce_credit_pay');
      assert.deepEqual([action.chat_id,action.scene_session_id,action.payload_json.telegram_chat_id,action.payload_json.target_message_id,
        action.payload_json.user_id,action.payload_json.sku,action.payload_json.quoted_crd,action.payload_json.purchase_context],
        [1,'scene',900,77,'owner',product.sku,53,product.purchase_context]);
      assert.equal(action.payload_json.video_id,product.purchase_context==='access_and_video'?videoId:null);
      if(product.feature_key==='scene_unlock' || (product.feature_key==='video_pass' && product.purchase_context==='access_only')){
        const origin=action.payload_json.commerce_origin as Record<string,unknown>;
        assert.deepEqual([origin.surface,origin.source_photo,origin.media_signature,origin.user_id],['photo',photoId,'signature','owner']);
      }else assert.equal(action.payload_json.commerce_origin,undefined);
    }
    assert.equal(attempts,0);assert.equal(invoices.length,0);
    const open=await click(service,products.find(p=>p.feature_key==='video_unlock')!.callback_data!);
    const selected=open.commerce_capabilities!.selected_purchase!;
    const credit=open.commerce_capabilities!.products.find(p=>p.sku===selected.sku)!.credit_payment!;
    const url=selected.payment_options[0]!.checkout_url;
    assert.equal(attempts,0);
    let callback=credit.callback_data;
    const openedInvoices=invoices.length;
    for(let repeat=0;repeat<2;repeat++){
      const outcome=await service.evaluate({event_type:'callback_query.received',chat_id:1,telegram_chat_id:900,
        inbound_message_id:77,callback_data:callback,raw_update:{callback_query:{id:'query',from:{id:900},data:callback,
          message:{message_id:77,chat:{id:900},caption:'Panel',reply_markup:{inline_keyboard:[
            [{text:'Stars',url},{text:'CRD',callback_data:callback}],
          ]}}}}});
      assert.equal(outcome.operation,'video_ui_ready');
      assert.equal(outcome.telegram_credit_ui?.balance,3);
      assert.equal(outcome.telegram_credit_ui?.topup_url,'https://web.example.test/?entry=telegram#profile/access');
      assert.deepEqual(outcome.commerce_capabilities?.selected_purchase?.payment_options.map(o=>o.checkout_url),[url]);
      const actual=outcome.commerce_capabilities!.products.find(p=>p.sku===selected.sku)!.credit_payment!;
      assert.equal(outcome.telegram_credit_ui?.insufficient_callback_data,actual.callback_data);
      callback=actual.callback_data;
    }
    assert.equal(attempts,2);assert.equal(invoices.length,openedInvoices);
  }
});

test('standalone subscription before character selection uses the verified wallet for both currencies and insufficient-balance retries', async t=>{
  const plans=config.MEDIA_SUBSCRIPTION_PLANS_JSON;
  const origin=config.WEB_PUBLIC_ORIGIN;
  t.after(()=>{config.MEDIA_SUBSCRIPTION_PLANS_JSON=plans;config.WEB_PUBLIC_ORIGIN=origin;});
  config.WEB_PUBLIC_ORIGIN='https://web.example.test';
  config.MEDIA_SUBSCRIPTION_PLANS_JSON=plans.map(plan=>({...plan,amount_crd:41}));
  const {service,repo,videos,tokens,invoices}=setup();
  const {InsufficientCreditsError}=await import('../src/web/types.js');
  const offer='isolated-command';
  const sceneOffer=videos.passOfferContext.bind(videos);
  videos.passOfferContext=async(...args)=>({...await sceneOffer(...args),scene_session_id:null,user_id:null,available:false});
  let balance=0;
  repo.getTelegramCreditState=async(chat,telegram)=>{assert.deepEqual([chat,telegram],[1,900]);return {user_id:'account-without-scene',balance,held:false};};
  repo.loadActiveSubscriptionOfferId=async()=>offer;
  repo.debitTelegramCredits=async()=>{throw new InsufficientCreditsError(41,balance);};
  const command=await service.evaluate({interaction_mode:'subscription_offer',chat_id:1,telegram_chat_id:900,
    commerce_capabilities_version:1,subscription_offer_reason:'subscription_command',idempotency_key:offer});
  assert.equal(command.operation,'subscription_offer_ready');
  assert.deepEqual([command.telegram_credit_ui?.command,command.telegram_credit_ui?.balance,command.telegram_credit_ui?.catalog_currency],[true,0,'crd']);
  assert.equal(command.commerce_capabilities!.products.filter(p=>p.subscription_tier && p.credit_payment).length,plans.length);
  const count=invoices.length;
  balance=12;
  const stars=await click(service,command.telegram_credit_ui!.catalog_toggles!.stars!);
  assert.deepEqual([stars.telegram_credit_ui?.balance,stars.telegram_credit_ui?.command,stars.telegram_credit_ui?.catalog_currency],[12,true,'stars']);
  const credits=await click(service,stars.telegram_credit_ui!.catalog_toggles!.crd!);
  assert.equal(credits.telegram_credit_ui?.catalog_currency,'crd');
  const pick=credits.commerce_capabilities!.products.find(p=>p.subscription_tier && p.credit_payment)!;
  const pay=pick.credit_payment!.callback_data;
  assert.equal(tokens.get(pay)?.payload_json.offer_id,offer);
  assert.equal(tokens.get(pay)?.payload_json.user_id,'account-without-scene');
  assert.equal(tokens.get(pay)?.scene_session_id,null);
  const failed=await service.evaluate({event_type:'callback_query.received',chat_id:1,telegram_chat_id:900,inbound_message_id:77,
    callback_data:pay,raw_update:{callback_query:{id:'query',from:{id:900},data:pay,
      message:{message_id:77,chat:{id:900},text:'Plans',reply_markup:{inline_keyboard:[[{text:'Plan',callback_data:pay}]]}}}}});
  assert.equal(failed.operation,'subscription_offer_ready');
  assert.equal(failed.telegram_credit_ui?.balance,12);
  const failedOffer=failed.commerce_capabilities!.products.find(p=>p.sku===pick.sku)!;
  assert.equal(failed.telegram_credit_ui?.insufficient_callback_data,failedOffer.credit_payment!.callback_data);
  assert.equal(failed.telegram_credit_ui?.command,true);
  assert.equal(invoices.length,count);
  repo.getTelegramCreditState=async()=>null;
  const unverified=await service.evaluate({interaction_mode:'subscription_offer',chat_id:1,telegram_chat_id:900,
    commerce_capabilities_version:1,subscription_offer_reason:'subscription_command',idempotency_key:'unverified-command'});
  assert.equal(unverified.telegram_credit_ui?.balance,undefined);
  assert.ok(unverified.commerce_capabilities!.products.some(p=>p.subscription_tier));
  assert.equal(unverified.commerce_capabilities!.products.some(p=>p.credit_payment),false);
});

test('an active Full account still gets the standalone credit controls without inventing a wallet balance', async t=>{
  const origin=config.WEB_PUBLIC_ORIGIN;
  t.after(()=>{config.WEB_PUBLIC_ORIGIN=origin;});
  config.WEB_PUBLIC_ORIGIN='https://web.example.test';
  const {service,repo}=setup({full_active:true,subscription_sku:'full',subscription_until:'2077-01-01T00:00:00Z'});
  const request={interaction_mode:'subscription_offer' as const,chat_id:1,telegram_chat_id:900,
    commerce_capabilities_version:1 as const,subscription_offer_reason:'subscription_command' as const,idempotency_key:'full-command'};
  for(const balance of [0,null,55]){
    repo.getTelegramCreditState=async()=>balance===null?null:{user_id:'owner',balance,held:false};
    const response=await service.evaluate(request);
    assert.equal(response.operation,'subscription_offer_ready');
    assert.equal(response.telegram_credit_ui?.command,true);
    assert.equal(response.telegram_credit_ui?.balance,balance??undefined);
    assert.equal(response.telegram_credit_ui?.topup_url,'https://web.example.test/?entry=telegram#profile/access');
    assert.equal(response.commerce_capabilities?.products.some(product=>product.subscription_tier),false);
  }
});

test('a Base upgrade with zero Stars difference and a positive CRD difference binds the sent catalog without an invoice', async t=>{
  const initial=config.MEDIA_SUBSCRIPTION_PLANS_JSON;
  t.after(()=>{config.MEDIA_SUBSCRIPTION_PLANS_JSON=initial;});
  config.MEDIA_SUBSCRIPTION_PLANS_JSON=initial.map(plan=>({...plan,amount_xtr:plan.tier==='full'?20:100,
    amount_crd:plan.tier==='full'?300:50}));
  const {service,repo,tokens,invoices}=setup({subscription_sku:'base',subscription_until:'2077-01-01T00:00:00Z'});
  const sent=await service.evaluate({interaction_mode:'subscription_offer',chat_id:1,telegram_chat_id:900,
    subscription_offer_reason:'subscription_command',idempotency_key:'credit-only-upgrade',commerce_capabilities_version:1});
  assert.equal(sent.operation,'subscription_offer_ready');
  const upgrades=sent.commerce_capabilities!.products.filter(product=>product.subscription_tier);
  assert.equal(upgrades.length,1);
  const upgrade=upgrades[0]!;
  assert.equal(upgrade.subscription_change,'upgrade');assert.equal(upgrade.currency,'CRD');assert.deepEqual(upgrade.prices,[]);
  const payment=upgrade.credit_payment!;
  assert.ok(payment.amount>0);assert.equal(tokens.get(payment.callback_data)?.payload_json.upgrade_base_sku,'base');
  assert.deepEqual(sent.subscription_credit_tokens,[payment.callback_data]);assert.equal(sent.telegram_credit_ui?.catalog_toggles,undefined);
  assert.deepEqual(sent.subscription_invoice_tokens,[]);assert.equal(invoices.length,0);
  let calls=0;
  repo.storeSubscriptionOfferMessageId=async(ids,chat,panel,kind)=>{calls++;assert.deepEqual([ids,chat,panel,kind],[[payment.callback_data],1,77,'credit']);return 1;};
  const finalize=await service.evaluate({interaction_mode:'finalize_subscription_offer',chat_id:1,telegram_chat_id:900,
    offer_message_id:77,subscription_invoice_tokens:sent.subscription_invoice_tokens,subscription_credit_tokens:sent.subscription_credit_tokens});
  assert.equal(finalize.offer_sent,true);assert.equal(calls,1);assert.equal(invoices.length,0);
});

test('photo navigation tokens are unique per chat and stable inside one chat',async()=>{
  const {service,tokens}=setup();
  type PanelTokens={videoPanelTokens:(base:unknown,delivery:VideoDelivery,action:string,uuid:string)=>
    Promise<{video_panel_requested_callback_data:string|null}>};
  const panelTokens=service as unknown as PanelTokens;
  const photoToken=async(chat:number)=>{
    const delivered:VideoDelivery={...delivery,chat_id:chat,status:'delivered',telegram_message_id:77};
    const nav=await panelTokens.videoPanelTokens({chat_id:chat,scene_session_id:'scene',target_message_id:77},
      delivered,'photo_next',photoId);
    return nav.video_panel_requested_callback_data!;
  };
  const first=await photoToken(1),second=await photoToken(2);
  assert.match(first,/^btn_[0-9a-f]{32}$/);
  assert.equal(Buffer.byteLength(first),36,'the photo token keeps its 36-byte Telegram form');
  assert.notEqual(first,second,'the same panel and photo in another chat cannot collide');
  assert.equal(await photoToken(1),first,'repeating the token inside one chat is deterministic');
  assert.equal(tokens.get(first)?.chat_id,1);
  assert.equal(tokens.get(second)?.chat_id,2);
  assert.notEqual(tokens.get(first),tokens.get(second),'each chat keeps its own stored photo token');
  assert.equal(tokens.get(first)?.payload_json.current_uuid,photoId);
  assert.equal(tokens.get(second)?.payload_json.current_uuid,photoId);
});

test('non-video purchases keep their pre-Stage-2 key while video purchases bind the clip',async()=>{
  const {createHash}=await import('node:crypto');
  const hash=(parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,24);
  type InvoiceRow={token:string;payload_json:Record<string,unknown>};
  const harness=setup();
  const {service,tokens,invoices}=harness;
  const purchase=async(feature:string,context:'access_only'|'access_and_video',
    state:ReturnType<typeof setup>=harness)=>{
    const root=await state.service.evaluate({interaction_mode:'video_context' as const,chat_id:1,telegram_chat_id:900,
      scene_session_id:'scene',media_signature:'signature',current_uuid:photoId,panel_message_id:77,
      commerce_capabilities_version:1 as const,ui_origin:'media_panel'});
    const product=root.commerce_capabilities!.products.find(item=>
      item.feature_key===feature&&item.purchase_context===context)!;
    const tokenRow=state.tokens.get(product.callback_data!)!;
    const before=(state.invoices as InvoiceRow[]).length;
    const result=await click(state.service,product.callback_data!);
    const invoice=(state.invoices as InvoiceRow[]).slice(before).find(row=>row.payload_json.feature_key===feature)!;
    const idempotency=String(invoice.payload_json.idempotency_key);
    const actual=feature==='scene_unlock'
      ? idempotency.replace(/^scene-unlock-click:/,'')
      : idempotency.replace(/^video:/,'').split(':')[0]!;
    const payload=tokenRow.payload_json as Record<string,unknown>;
    const parts:unknown[]=[1,'scene',77,payload.product_step,feature,payload.purchase_variant??null,null,
      payload.quoted_xtr,payload.quoted_rub,payload.source_photo??null,payload.media_signature??null];
    if(payload.product_step==='video')parts.push(payload.video_id??null);
    return {result,invoice,actual,expected:hash(parts),tokenRow};
  };
  const scene=await purchase('scene_unlock','access_only');
  assert.equal(scene.actual,scene.expected,'scene_unlock keeps the exact pre-Stage-2 hash');
  assert.equal(scene.expected.length,24);
  const sceneSnapshot=JSON.stringify(scene.invoice);
  const passScene=await purchase('video_pass','access_only');
  assert.equal(passScene.actual,passScene.expected,'access-only VideoPass never appends a clip id');
  const unlock=await purchase('video_unlock','access_and_video');
  assert.equal(unlock.actual,unlock.expected,'a video unlock binds the quoted clip');
  assert.notEqual(unlock.actual,hash([1,'scene',77,'video','video_unlock',null,null,
    unlock.tokenRow.payload_json.quoted_xtr,unlock.tokenRow.payload_json.quoted_rub,
    unlock.tokenRow.payload_json.source_photo,unlock.tokenRow.payload_json.media_signature]));
  const passVideo=await purchase('video_pass','access_and_video');
  assert.equal(passVideo.actual,passVideo.expected,'a stage-video VideoPass binds the quoted clip');

  const repeat=await purchase('video_unlock','access_and_video');
  assert.equal(repeat.actual,unlock.actual,'repeating the same video purchase keeps its key');
  assert.equal(JSON.stringify(scene.invoice),sceneSnapshot,'older payment snapshots are never rewritten');
  assert.equal(tokens.get(scene.tokenRow.token!)?.action_kind,'commerce_pay');

  const changed=await purchase('video_unlock','access_and_video',
    setup({video:{...context.video!,video_id:'00000000-0000-4000-8000-000000000003'}}));
  assert.notEqual(changed.actual,unlock.actual,'a different clip produces a different key');
});
