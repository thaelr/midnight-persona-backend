import {creditPackageFixture,setMediaPlanFixture} from './commerceConfig.js';
/** Local browser fixture: real HTTP routes/repositories/Postgres, synthetic Auth/payment transport.
 * Never load production credentials. Database must be a dedicated loopback test database.
 */
import {readFile,writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {randomInt,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import type {WebAuthenticator} from '../../src/web/auth.js';
import {installTestEnv} from '../testEnv.js';

const database=process.env.TEST_DATABASE_URL;
if(!database)throw new Error('TEST_DATABASE_URL required');
const target=new URL(database);
const handoff=process.env.LOCAL_FIXTURE_TELEGRAM_HANDOFF==='1';
const creditMode=process.env.LOCAL_FIXTURE_CREDITS;
const credit=creditMode==='on'||creditMode==='off';
const g4=process.env.LOCAL_FIXTURE_COMMERCE==='1'||credit;
const nativeOpening=process.env.LOCAL_FIXTURE_WEB_OPENING==='1';
if(nativeOpening&&(creditMode!=='on'||!process.env.LOCAL_N8N_URL))throw new Error('Native Web opening requires credits and a local n8n worker');
if(g4 && handoff)throw new Error('Select one local fixture mode');
const allowedDatabases=credit?['/mp_v31_credit_gateway2_test']:g4?['/mp_v31_release_g4_commerce_test']:['/mp_v31_media_native_test','/mp_v31_credit_engine_test','/mp_v31_arch_native_product_test','/mp_v31_golden_acceptance_test',handoff?'/mp_v31_release_handoff_test':'/mp_v31_browser_test'];
if(!['127.0.0.1','localhost'].includes(target.hostname)||!allowedDatabases.includes(target.pathname))throw new Error('Dedicated local browser database required');
const publicOrigin='https://127.0.0.1:55472';
const port=credit||process.env.LOCAL_FIXTURE_EPHEMERAL_PORT==='1'?0:g4?55474:handoff?55471:55451;
process.env.NODE_ENV='test';
process.env.DATABASE_URL=database;
process.env.INTERNAL_API_KEY='local-integrated-fixture-key';
process.env.WEB_ENABLED='false';
process.env.WEB_ALLOWED_ORIGINS=credit?'http://127.0.0.1:18240':g4?'http://127.0.0.1:5176':handoff?publicOrigin:'http://127.0.0.1:5177';
if(handoff) process.env.WEB_PUBLIC_ORIGIN=publicOrigin;
process.env.SBP_ENABLED='false';
process.env.NOWPAYMENTS_ENABLED='false';
const checkQuota = process.env.LOCAL_FIXTURE_AUTH_QUOTA === '1';
if (checkQuota||handoff) process.env.DAILY_FREE_LIMITS_JSON = JSON.stringify({messages:10, registered_messages:20, photos:3});
process.env.TG_BOT_TOKEN='local-fixture-no-external-telegram';
setMediaPlanFixture('subscriptions',[{sku:'browser_base',title:'Fixture Base',description:'Neutral local plan',label:'Base',button_text:'Buy',amount_xtr:10,amount_rub:100,amount_crd:creditMode==='on'?500:100,days:30}]);
setMediaPlanFixture('photos',[{sku:'browser_photo',title:'Fixture Photo',description:'Neutral local photo',label:'Photo',button_text:'Buy',amount_xtr:10,amount_rub:100,amount_crd:100}]);
setMediaPlanFixture('actions',[{sku:'browser_skip',feature_key:'fast_scene_skip',title:'Fixture Skip',description:'Neutral local action',label:'Skip',button_text:'Buy',amount_xtr:10,amount_rub:100,amount_crd:100}]);
if(credit){
 process.env.WEB_CREDITS_ENABLED=creditMode==='on'?'true':'false';
 process.env.WEB_CREDIT_TOPUP_PROVIDERS='nowpayments';
 process.env.WEB_CREDIT_PACKAGES_JSON=JSON.stringify({...creditPackageFixture,max_base:10000});
}
if(nativeOpening)process.env.MEDIA_STORAGE_BASE_URL='https://scene-assets.example.test';
installTestEnv();
// Any accidentally reached external transport fails closed in this test process.
const nativeFetch=globalThis.fetch;
globalThis.fetch=(input,init)=>{
 const url=new URL(input instanceof Request?input.url:String(input));
 if(!['127.0.0.1','localhost'].includes(url.hostname))return Promise.reject(new Error('External network disabled in local fixture'));
 return nativeFetch(input,init);
};
const [{sql},{WebRepository},{WebFeaturesRepository},{LocalizationService},{LocalizationRepository},{buildApp},{SupabaseAuthVerifier,WebAuthError},{WebCommerceService},{WebCommerceRepository},{PaymentProviderRegistry},{MediaCommerceDecisionService},{MediaCommerceRepository},{WebDeliveryWorker,createWebDeliveryTransport}]=await Promise.all([
 import('../../src/db.js'),import('../../src/modules/chats/webRepository.js'),import('../../src/web/featuresRepository.js'),import('../../src/localization.js'),import('../../src/localizationRepository.js'),import('../../src/server.js'),import('../../src/web/auth.js'),import('../../src/web/commerce.js'),import('../../src/modules/commerce/webPurchaseRepository.js'),import('../../src/payments/providers.js'),import('../../src/application/mediaCommerceDecision.js'),import('../../src/application/mediaCommerceRepository.js'),import('../../src/web/delivery.js'),
]);
if(!credit)await sql`UPDATE public.characters SET name='Neutral character '||character_i::text,name_translations_json='{}',description='Neutral local fixture',description_translations_json='{"en":"Neutral local fixture","ru":"Нейтральная тестовая запись"}',gallery_photo_url=NULL,menu_photo_url=NULL,gallery_photo_urls_json='{}',menu_photo_urls_json='{}',scene_start_exposition_text='A neutral test room.',scene_start_greeting_text='Hello from the local fixture.',scene_start_exposition_translations_json='{"en":"A neutral test room.","ru":"Тестовая комната."}',scene_start_greeting_translations_json='{"en":"Hello from the local fixture.","ru":"Тестовое приветствие."}',fast_mode_scene_start_exposition_text='A neutral test room.',fast_mode_scene_start_greeting_text='Hello from the local fixture.',fast_mode_scene_start_exposition_translations_json='{"en":"A neutral test room.","ru":"Тестовая комната."}',fast_mode_scene_start_greeting_translations_json='{"en":"Hello from the local fixture.","ru":"Тестовое приветствие."}'`;
if(nativeOpening){
 for(const [entryType,id,exposition,greeting] of [
  ['roleplay','376f9970-5e99-4338-bd5e-1189c0ad856c','The path passes a quiet garden.','Shall we walk through the garden?'],
  ['fast','432c8daa-25d0-49dc-8648-5ffb294b41c3','The fountain is just ahead.','Shall we stop by the fountain?'],
 ] as const){
  await sql`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status)
   VALUES(1,${id},'outside_close_standing_clothed_front','media_bucket',${entryType+'.png'},'ready') ON CONFLICT DO NOTHING`;
  await sql`UPDATE public.character_scene_starts SET start_photo_uuids_json=${sql.json([id])},
   exposition_translations_json=${sql.json({en:exposition,ru:exposition})},
   greeting_translations_json=${sql.json({en:greeting,ru:greeting})}
   WHERE character_i=1 AND entry_type=${entryType} AND preset_order=0`;
 }
}
const repository=new WebRepository();
const authId=process.env.LOCAL_FIXTURE_AUTH_ID??randomUUID();
const telegramId=handoff?randomInt(5_000_000_000,9_000_000_000):null;
const profile=handoff
  ? (await sql<{user_id:string}[]>`INSERT INTO public.users(display_name,language,language_confirmed_at,age_confirmed_at,terms_accepted_at)
      VALUES('Local Telegram reader','en',now(),now(),now()) RETURNING user_id`)[0]!
  : await repository.bootstrap({auth_user_id:authId,is_anonymous:true,display_name:'Local browser reader',locale:'en'});
if(!handoff){
 await repository.updateMe(profile.user_id,{language:'en'});
 await repository.confirmAge(profile.user_id);await repository.acceptTerms(profile.user_id);
}
const expires=Math.floor(Date.now()/1000)+36000;
const accessToken=Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url')+'.'+Buffer.from(JSON.stringify({sub:authId,exp:expires})).toString('base64url')+'.local-fixture';
const emailToken=Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url')+'.'+Buffer.from(JSON.stringify({sub:authId,exp:expires,is_anonymous:false})).toString('base64url')+'.local-fixture';
const fixtureEmail = 'reader@example.test';
const identities = [{user_id:authId,provider:'email',identity_data:{email:fixtureEmail}}];
const telegramUser={id:authId,aud:'authenticated',role:'authenticated',is_anonymous:false,
  app_metadata:{provider:'custom:telegram',providers:['custom:telegram']},user_metadata:{},
  identities:[{provider:'custom:telegram',user_id:authId,identity_data:{iss:'https://oauth.telegram.org',sub:'local-opaque-subject',custom_claims:{id:telegramId}}}],
  created_at:'2026-01-01T00:00:00Z'};
const authenticator: WebAuthenticator = checkQuota||handoff||credit
  ? new SupabaseAuthVerifier('https://mp-test.supabase.co', 'fixture-public-key', async (_url, init) => {
      const header = new Headers(init?.headers).get('Authorization');
      if(handoff) return header==='Bearer '+accessToken ? Response.json(telegramUser) : Response.json({error:'unknown_fixture_user'},{status:401});
      if (header === 'Bearer ' + accessToken) return Response.json({id:authId,is_anonymous:true,identities:[]});
      if (header === 'Bearer ' + emailToken) return Response.json({id:authId,is_anonymous:false,email:fixtureEmail,email_confirmed_at:'2026-01-01T00:00:00Z',identities});
      return Response.json({error:'unknown_fixture_user'},{status:401});
    },1000,handoff?'custom:telegram':'')
  : {async verify(header) {
      if(header !== 'Bearer '+accessToken) throw new WebAuthError(401,'invalid_session');
      return {auth_user_id:authId,is_anonymous:true,display_name:'Local browser reader',locale:'en'};
    }};
const localization=new LocalizationService(new LocalizationRepository(),{characterGalleryOrder:[1],characterVoteUrl:''});
let providerCreates=0;
const providers=new PaymentProviderRegistry([{id:'sbp',platforms:['web'],async create(input){providerCreates++;return {external_id:input.attempt_id,external_kind:'payment',checkout_url:'https://payments.invalid/fixture/'+input.attempt_id,expires_at:null};}}]);
if(g4){
 const {NowPaymentsProvider}=await import('../../src/payments/nowpayments.js');
 providers.register(new NowPaymentsProvider({
  apiBaseUrl:'https://billing.invalid/v1',apiKey:'local-only',ipnSecret:'offline-g4-notification',
  callbackUrl:'https://gateway.invalid/web/commerce/nowpayments/ipn',successUrl:'https://client.invalid/return',cancelUrl:'https://client.invalid/cancel',
  fetchImpl:async(url,init)=>{
   assert.equal(String(url),'https://billing.invalid/v1/invoice');assert.equal(init?.method,'POST');
   const order=JSON.parse(String(init.body)),id=String(Date.now()*1000+(++providerCreates));
   return Response.json({id,order_id:order.order_id,price_amount:order.price_amount,price_currency:order.price_currency,invoice_url:'https://checkout.invalid/invoices/'+id});
  }
 }));
}
// Only provider availability is synthetic; prices/quote/dedupe/persistence remain real.
const decisions=new MediaCommerceDecisionService(new MediaCommerceRepository(),handoff?{
 async createStarsInvoice(){return {invoice_link:'https://payments.invalid/local-stars'};}
}:undefined,undefined,undefined,undefined,localization);
const commerce=new WebCommerceService(new WebCommerceRepository(),providers,decisions,repository,{
 getNamespace:localization.getNamespace.bind(localization),getExactNamespace:localization.getExactNamespace.bind(localization),getTelegramCopy:localization.getTelegramCopy.bind(localization),getPaymentMethods:g4?localization.getPaymentMethods.bind(localization):async()=>['sbp'],
});
const worker=process.env.LOCAL_N8N_URL?new WebDeliveryWorker({store:repository,transport:createWebDeliveryTransport({url:process.env.LOCAL_N8N_URL,secret:'local-web-fixture-secret',timeoutMs:10000,allowLoopbackHttp:true}),maxAttempts:3,leaseMs:30000,pollMs:300}):undefined;
const app=buildApp({logger:false,localizationService:localization,...(handoff?{mediaCommerceDecisionService:decisions}:{}),web:{repository,localization,features:new WebFeaturesRepository(repository),commerce,...(worker?{deliveryWorker:worker}:{}),authenticator}});
app.get('/fixture/metrics',async()=>({providerCreates,worker:Boolean(worker)}));
if(g4)app.get<{Params:{id:string}}>('/fixture/commerce/:id',async req=>{
 const [row]=await sql`SELECT p.purchase_id,p.status,p.external_invoice_id,p.quote->>'amount' AS amount,p.quote->>'currency' AS currency,
  t.status AS token_status, u.subscription_sku,u.subscription_until
  FROM app_private.web_purchases p JOIN public.interaction_tokens t ON t.token=p.payment_token
  JOIN public.users u ON u.user_id=p.user_id WHERE p.purchase_id=${req.params.id}::uuid AND p.user_id=${profile.user_id}`;
 return row??{};
});
if(credit)app.get('/fixture/credit-movements',async()=>sql`
 SELECT reason,sum(amount)::int AS amount,count(*)::int AS events
 FROM app_private.credit_ledger WHERE user_id=${profile.user_id} GROUP BY reason ORDER BY reason`);
let handoffData;
if(handoff&&telegramId){
 const scene='local-handoff-'+randomUUID(),owner=profile.user_id;
 await sql`INSERT INTO public.user_identities(user_id,provider,external_id) VALUES(${owner},'telegram',${String(telegramId)})`;
 const [chat]=await sql<{chat_code:string}[]>`INSERT INTO public.chat_state(chat_id,source,source_user_id,user_id,character_i,selected_character_i,active_scene_session_id,current_turn_no,scene_turn_no)
   VALUES(${telegramId},'telegram',${telegramId},${owner},1,1,${scene},0,0) RETURNING chat_code`;
 await sql`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${telegramId},${scene},'roleplay',1)`;
 const opening='This is our original Telegram conversation.';
 await sql`INSERT INTO public.chat_messages(chat_id,scene_session_id,sender_type,event_type,message_text,source,turn_no,seq_in_turn)
   VALUES(${telegramId},${scene},'assistant','scene.start.greeting',${opening},'telegram',0,1)`;
 app.get('/fixture/handoff-state',async()=>{
   const [counts]=await sql`SELECT
    (SELECT count(*)::int FROM app_private.message_admissions WHERE chat_id=${telegramId} AND source='telegram') AS telegram,
    (SELECT count(*)::int FROM app_private.message_admissions WHERE chat_id=${telegramId} AND source='web') AS web,
    (SELECT count(*)::int FROM app_private.web_operations WHERE chat_id=${telegramId} AND action='message') AS operations,
    (SELECT count(*)::int FROM public.chat_state WHERE user_id=${owner} AND is_active) AS chats,
    (SELECT count(*)::int FROM public.chat_scene_sessions WHERE chat_id=${telegramId}) AS scenes`;
   return counts;
 });
 const internal=async(path:string,payload:Record<string,unknown>)=>{
   const response=await app.inject({method:'POST',url:path,headers:{'x-internal-api-key':'local-integrated-fixture-key'},payload});
   assert.equal(response.statusCode,200,response.body);
   return response.json();
 };
 const inbound={chat_id:telegramId,source:'telegram',source_user_id:telegramId,character_i:1,scene_mode:'roleplay',
   event_type:'message.text.received',message_type:'text',user_message:'A neutral Telegram question.'};
 const nativeTelegram=process.env.LOCAL_NATIVE_TELEGRAM==='1';
 let decision;
 for(let n=1;n<=(nativeTelegram?9:11);n++){
   decision=await internal('/v1/router-decision',{...inbound,update_id:telegramId+n,inbound_message_id:n});
   if(n<=10)assert.equal(decision.action,'run_scene_core');
 }
 if(nativeTelegram){
   assert.equal(await repository.resolveIdentity(authId),null);
   handoffData={code:chat!.chat_code,scene,opening,telegramUser,telegramId,nativeTelegram:true};
 }else{
 assert.equal(decision.subscription_offer_reason,'daily_turn_limit');assert.equal(decision.turns_today,10);
 const offer=await internal('/v1/media-commerce-decision',{...decision,interaction_mode:'subscription_offer',idempotency_key:'handoff-'+scene});
 const workflowPath=new URL('../../../Dialogue-Engine-n8n-Flow/RUS Media Commerce Flow v4.json',import.meta.url);
 const workflow=JSON.parse(await readFile(workflowPath,'utf8')) as {nodes:{name:string;parameters:{jsCode:string}}[]};
 const render=(name:string,input:unknown)=>{
   const node=workflow.nodes.find(n=>n.name===name);assert.ok(node);
   return new Function('$json','$items',node.parameters.jsCode)(input,()=>[{json:offer}])[0].json;
 };
 const message=render('Build video-only panel markup',render('Build subscription offer message',offer));
 const buttons=(message.reply_markup.inline_keyboard as {url?:string;text:string}[][]).flat()
   .filter(button=>button.url&&button.text===offer.commerce_ui?.web_continuation?.button_text);
 assert.equal(buttons.length,1,'actual Telegram markup must contain one Web button');
 const link=new URL(buttons[0]!.url!);assert.equal(link.origin,publicOrigin);assert.equal(link.searchParams.get('chat'),chat!.chat_code);
 assert.equal(await repository.resolveIdentity(authId),null,'the Telegram account must have no Web login yet');
 handoffData={url:link.href,buttonText:buttons[0]!.text,code:chat!.chat_code,scene,opening,telegramUser,telegramAccepted:10,telegramDenied:1};
 }
}
const gatewayOrigin=await app.listen({host:'127.0.0.1',port});
const fixture={authId,userId:profile.user_id,accessToken,expires,gateway:gatewayOrigin,database:target.pathname.slice(1),worker:Boolean(worker),...(checkQuota||credit?{emailToken,fixtureEmail}:{}),...(handoffData?{handoff:handoffData}:{})};
const evidenceRoot=resolve(process.env.MP_TEST_EVIDENCE_DIR??(existsSync('../DELIVERY_MANIFEST.json')?'../verification':'../../verification'));
await writeFile(resolve(evidenceRoot,'browser-fixture.json'),JSON.stringify(fixture,null,2));
console.log(`Local integrated Gateway ready on ${gatewayOrigin}; synthetic Auth/payment adapter; real PostgreSQL.`);
for(const signal of ['SIGINT','SIGTERM'] as const)process.on(signal,()=>{void(async()=>{await app.close();await sql.end({timeout:5});process.exit(0);})();});
