import {creditPackageFixture,setMediaPlanFixture} from './support/commerceConfig.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,createHmac,randomInt,randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import postgres from 'postgres';
import {installTestEnv,testTelegramUxCopy} from './testEnv.js';
import {assertWebContract} from './support/webContract.js';
import type {WebIdentity} from '../src/web/types.js';

test('credit commerce with real HTTP, SQL, identity and signed provider fixtures',async(t)=>{
 const url=process.env.TEST_DATABASE_URL;
 assert.ok(url && ['127.0.0.1','localhost'].includes(new URL(url).hostname) && new URL(url).pathname.endsWith('_test'));
 installTestEnv();
 Object.assign(process.env,{DATABASE_URL:url,WEB_CREDITS_ENABLED:'true',WEB_CREDIT_TOPUP_PROVIDERS:'nowpayments,sbp,paymentwings',
  WEB_CREDIT_PACKAGES_JSON:JSON.stringify({...creditPackageFixture,max_base:10000})});
 const invoice={title:'Test item',description:'Synthetic item',label:'Test',button_text:'Buy',amount_xtr:10,amount_rub:99,amount_crd:70};
 setMediaPlanFixture('subscriptions',[{...invoice,sku:'credit_test_base',days:7},{...invoice,sku:'credit_test_other',amount_rub:null,amount_crd:60,days:7}]);
 setMediaPlanFixture('photos',[{...invoice,sku:'credit_test_photo'}]);
 setMediaPlanFixture('actions',[{...invoice,sku:'credit_test_scene',feature_key:'scene_unlock'}]);
 const [{WebRepository},{WebCommerceRepository},{WebCommerceService},{MediaCommerceDecisionService},{MediaCommerceRepository},{PaymentProviderRegistry},
  {NowPaymentsProvider,canonicalNowPaymentsJson},{registerWebCommerceRoutes},{config}]=await Promise.all([
  import('../src/modules/chats/webRepository.js'),import('../src/modules/commerce/webPurchaseRepository.js'),import('../src/web/commerce.js'),
  import('../src/application/mediaCommerceDecision.js'),import('../src/application/mediaCommerceRepository.js'),import('../src/payments/providers.js'),
  import('../src/payments/nowpayments.js'),import('../src/web/commerceRoutes.js'),import('../src/config.js')]);
 const db=postgres(url,{max:10,prepare:false,onnotice:()=>{}});t.after(()=>db.end());
 const accounts=new WebRepository(db), repo=new WebCommerceRepository(db);
 const decisions=new MediaCommerceDecisionService(new MediaCommerceRepository(db),{async createStarsInvoice(){throw new Error('Unexpected Stars checkout');}},
  null,undefined,undefined,{async getTelegramCopy(){return testTelegramUxCopy;}});
 const secret='synthetic-credit-contract';
 let creates=0;
 let lastCheckout:Record<string,unknown>={};
 const statusResponses=new Map<string,Record<string,unknown>>();
 const statusChecks:string[]=[];
 const provider=new NowPaymentsProvider({apiKey:'fixture',ipnSecret:secret,callbackUrl:'https://fixture.invalid/ipn',
  successUrl:'https://fixture.invalid/ok',cancelUrl:'https://fixture.invalid/cancel',fetchImpl:async(url,init)=>{
   if(!init?.body){
    const id=new URL(String(url)).pathname.split('/').at(-1)!;
    statusChecks.push(id);
    const response=statusResponses.get(id);
    return response?Response.json(response):new Response(null,{status:404});
   }
   const request=JSON.parse(String(init.body));lastCheckout=request;creates++;
   return Response.json({...request,id:String(randomInt(100000000,999999999)),invoice_url:'https://nowpayments.io/payment/fixture'});
  }});
 const {PaymentWingsProvider}=await import('../src/payments/paymentwings.js');
 const {SbpProvider}=await import('../src/payments/providers.js');
 const wings=new PaymentWingsProvider({mode:'sandbox',enabled:true,publicKey:'test',privateKey:'test',webhookKeys:{sandbox:'test-hook'},
  feePolicy:config.webCredits.paymentWingsFeePolicy,timeoutMs:1000,webhookUrl:'https://fixture.invalid/ipn',successUrl:'https://fixture.invalid/ok',cancelUrl:'https://fixture.invalid/cancel',
  fetchImpl:async()=>Response.json({ok:true,request_id:'local-proof',data:{transaction_id:randomUUID(),mode:'sandbox',url:'https://pay.paymentwings.com/fixture'}})});
 const sbp=new SbpProvider({async createPayment(){return {external_payment_id:randomUUID(),checkout_url:'https://pay.platega.io/fixture',provider_expires_at:null};}},
  {merchantId:'fixture-merchant',secret:'fixture-secret'},'https://platega.fixture.invalid');
 const {LocalizationService}=await import('../src/localization.js');
 const paymentMethods:Record<string,string[]>={en:['nowpayments'],ru:['paymentwings']};
 const localization=new LocalizationService({load:async(locale,namespace)=>
  namespace==='payment_methods'?{web:paymentMethods[locale]??[]}:{}},{characterGalleryOrder:[],characterVoteUrl:''});
 const service=new WebCommerceService(repo,new PaymentProviderRegistry([provider,sbp,wings]),decisions,accounts,localization);
 const app=Fastify();
 const identities=new Map<string,WebIdentity>();
 registerWebCommerceRoutes(app,{repository:accounts,commerce:service,authenticator:{async verify(key){
  const id=identities.get(key??'');assert.ok(id);return id;
 }}});
 const authUsers=new Map<string,Record<string,unknown>>();
 const [{SupabaseAuthVerifier},{registerWebRoutes}]=await Promise.all([import('../src/web/auth.js'),import('../src/web/routes.js')]);
 const verifier=new SupabaseAuthVerifier('https://auth.example.test','registration-fixture',async(target,init)=>{
  assert.equal(String(target),'https://auth.example.test/auth/v1/user');assert.equal(init?.method,'GET');
  const user=authUsers.get(new Headers(init?.headers).get('authorization')??'');
  return user?Response.json(user):new Response(null,{status:401});
 },1000,'custom:telegram');
 registerWebRoutes(app,{authenticator:verifier,repository:accounts,localization:{
  getNamespace:async()=>({}),getExactNamespace:async()=>({}),getEnabledLanguages:async()=>[],isEnabledLanguage:async()=>true
 }});
 const address=await app.listen({port:0,host:'127.0.0.1'});t.after(()=>app.close());
 const http=async(path:string,key:string,body?:unknown,sig?:string)=>{
  const response=await fetch(address+path,{method:body===undefined?'GET':'POST',headers:{authorization:key,...(body===undefined?{}:{'content-type':'application/json'}),...(sig?{'x-nowpayments-sig':sig}:{})},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:response.status,data:await response.json() as Record<string,any>};
 };
 const setup=async(anonymous=false)=>{
  const id:WebIdentity={auth_user_id:randomUUID(),is_anonymous:anonymous,auth_methods:anonymous?[]:['email'],display_name:'Credit fixture',locale:'en'};
  identities.set(id.auth_user_id,id);
  const user=(await accounts.bootstrap(id)).user_id;
  await accounts.updateMe(user,{language:'en'});await accounts.confirmAge(user);await accounts.acceptTerms(user);
  return {user,key:id.auth_user_id,id};
 };
 const request=(key:string,body:unknown)=>http('/web/commerce/purchases',key,body);
 const ent=(key:string)=>http('/web/commerce/entitlements',key);
 const topup=(base:number,client=randomUUID())=>{
  const pack=creditPackageFixture.packages.find(item=>item.credits===base);
  return {sku:'credit_topup',client_message_id:client,provider:'nowpayments',settlement:'external',
    topup_credits:base,expected_price:{amount:((pack?.USD??base)/100).toFixed(2),currency:'USD'},expected_bonus_credits:pack?.bonus??0};
 };
 const invoiceEvent=async(order:string)=>{
  const p=await repo.getById(order);assert.ok(p?.external_invoice_id);
  return {invoice_id:p.external_invoice_id,payment_id:String(randomInt(1000000000,1999999999)),order_id:order,
   payment_status:'finished',price_amount:p.quote.amount,price_currency:p.quote.currency.toLowerCase(),pay_amount:'0.10',actually_paid:'0.10',pay_currency:'btc'};
 };
 type InvoiceEvent=Omit<Awaited<ReturnType<typeof invoiceEvent>>,'invoice_id'>&{invoice_id?:string|null};
 const signature=(body:InvoiceEvent)=>createHmac('sha512',secret).update(canonicalNowPaymentsJson(body)).digest('hex');
 const ipn=(body:InvoiceEvent)=>http('/web/commerce/nowpayments/ipn','',body,signature(body));
 const openTopup=async(key:string,credits=100)=>{
  const created=await request(key,topup(credits));
  assert.equal(created.status,202,JSON.stringify(created));assert.equal(created.data.status,'pending');
  return invoiceEvent(created.data.purchase_id);
 };
 const secondAttempt=(first:InvoiceEvent)=>({...first,payment_id:String(randomInt(2_000_000_000,9_999_999_999))});
 const finance=async(id:string)=>{
  const [order]=await db`SELECT p.status,p.external_payment_id,p.provider_data,p.credit_review,p.error_code,
   t.status AS token_status,t.external_payment_id AS token_payment_id,t.paid_at
   FROM app_private.web_purchases p JOIN public.interaction_tokens t ON t.token=p.payment_token
   WHERE p.purchase_id=${id}`;
  assert.ok(order);
  return order;
 };
 const attempts=async(id:string)=>{
  const rows=await db`SELECT * FROM app_private.web_payment_attempts WHERE purchase_id=${id}`;
  return new Map(rows.map(row=>[row.external_payment_id,row]));
 };
 const movements=async(id:string)=>[...await db`SELECT reason,amount::int FROM app_private.credit_ledger WHERE purchase_id=${id} ORDER BY reason,amount`];
 const purchaseStatus=(key:string,id:string)=>http('/web/commerce/purchases/'+id,key);
 const spend=(sku='credit_test_base',amount=70)=>({sku,client_message_id:randomUUID(),settlement:'credits',expected_price:{amount:String(amount),currency:'CRD'}});
 const owner=await setup(),guest=await setup(true);
 await t.test('C03 registration rewards require an owned verified email, Google or Telegram identity',async(t)=>{
  const ledger=async(userId:string)=>{
   const [row]=await db`select count(*)::int as entries, count(*) filter (where reason='registration')::int as grants,
                         coalesce(sum(amount),0)::int as balance from app_private.credit_ledger where user_id=${userId}`;
   return {entries:row!.entries,grants:row!.grants,balance:row!.balance};
  };
  const bootstrap=async(profile:Record<string,unknown>)=>{
   const token='Bearer '+randomUUID();
   authUsers.set(token,profile);
   return http('/web/auth/bootstrap',token,{});
  };
  const emailId=randomUUID(),googleId=randomUUID(),telegramId=randomUUID();
  const telegramPeer=randomInt(5_000_000_000,9_000_000_000),email=emailId+'@example.test';
  const emailIdentity={provider:'email',user_id:emailId,identity_data:{email}};
  const guest=await bootstrap({id:emailId,is_anonymous:true,identities:[]});
  assert.equal(guest.status,200);assert.equal(guest.data.registered,false);
  const empty={entries:0,grants:0,balance:0};
  assert.deepEqual(await ledger(guest.data.user_id),empty);
  const rejected=[
   {id:emailId,is_anonymous:false,email,identities:[emailIdentity],user_metadata:{email_verified:true}},
   {id:emailId,is_anonymous:false,identities:[{provider:'google',user_id:googleId}]},
   {id:emailId,is_anonymous:false,identities:[],user_metadata:{provider:'custom:telegram',custom_claims:{id:telegramPeer}}}
  ];
  for(const profile of rejected){
   assert.equal((await bootstrap(profile)).status,403);assert.deepEqual(await ledger(guest.data.user_id),empty);
  }
  const profiles={
   email:{id:emailId,is_anonymous:false,email,email_confirmed_at:new Date().toISOString(),identities:[emailIdentity]},
   google:{id:googleId,is_anonymous:false,identities:[{provider:'google',user_id:googleId}]},
   telegram:{id:telegramId,is_anonymous:false,identities:[{provider:'custom:telegram',user_id:telegramId,
    identity_data:{iss:'https://oauth.telegram.org',sub:'fixture-subject',custom_claims:{id:telegramPeer}}}]}
  };
  const owners=new Set<string>();
  const observed:Record<string,unknown>={};
  for(const [method,profile] of Object.entries(profiles)){
   const verified=await bootstrap(profile);
   assert.equal(verified.status,200,JSON.stringify(verified.data));assert.equal(verified.data.registered,true);
   assert.deepEqual(verified.data.auth_methods,[method]);
   const user=verified.data.user_id;owners.add(user);
   if(method==='email')assert.equal(user,guest.data.user_id);
   const initial=await ledger(user);
   assert.deepEqual(initial,{entries:1,grants:1,balance:200});
   for(const replay of await Promise.all([bootstrap(profile),bootstrap(profile)])){
    assert.equal(replay.status,200);assert.equal(replay.data.user_id,user);
   }
   const after=await ledger(user);assert.deepEqual(after,initial);
   observed[method]={...after,replay_delta:after.balance-initial.balance};
  }
  assert.equal(owners.size,3);
  t.diagnostic('C03 '+JSON.stringify({canonical_accounts:owners.size,guest_balance:0,email_kept_guest_owner:true,
   untrusted_profiles_rejected:rejected.length,untrusted_balance:0,concurrent_replays_per_owner:2,methods:observed}));
 });
 await t.test('registration and channel boundary, repeated confirmed bootstrap, empty guest',async()=>{
  assert.equal((await ent(guest.key)).data.credit_balance,0);
  assert.equal((await request(guest.key,topup(100))).data.error,'registration_required');
  assert.equal((await request(guest.key,spend())).data.error,'registration_required');
  await Promise.all([accounts.bootstrap(owner.id),accounts.bootstrap({...owner.id,auth_methods:['google']})]);
  assert.equal((await ent(owner.key)).data.credit_balance,200);
  const catalog=await http('/web/commerce/catalog',owner.key);assertWebContract('Catalog',catalog.data);
  assert.equal(catalog.data.credit_topup.min_base,100);
  const plan=config.MEDIA_SUBSCRIPTION_PLANS_JSON.find(plan=>plan.sku==='credit_test_base')!;
  const old=plan.amount_crd;
  try{
   plan.amount_crd=230;
   const shortfall=await request(owner.key,spend(plan.sku,230));
   assert.equal(shortfall.status,402);
   assert.deepEqual(shortfall.data.details,{required:230,current:200,shortfall:30});
  }finally{plan.amount_crd=old;}
 });
 await t.test('first verified bootstrap after enable rewards an existing owner once',async()=>{
  const settings=config.webCredits, original=settings.registrationReward;
  const rows=async(user:string)=>db.unsafe("SELECT amount::int FROM app_private.credit_ledger WHERE user_id=$1 AND reason='registration'",[user]);
  try {
   settings.enabled=false;
   const existing=await setup();
   assert.equal((await rows(existing.user)).length,0);
   settings.enabled=true;
   settings.registrationReward=0;
   await accounts.bootstrap(existing.id);
   assert.equal((await rows(existing.user)).length,0);
   settings.registrationReward=original;
   await accounts.bootstrap(existing.id);
   settings.registrationReward=original+10;
   await accounts.bootstrap(existing.id);
   assert.deepEqual((await rows(existing.user)).map(row=>row.amount),[original]);
  }finally{settings.enabled=true;settings.registrationReward=original;}
 });
 await t.test('new hosted top-ups freeze USD amounts and grant bonuses only for packages',async()=>{
  const user=await setup();
  let balance=200;
  for(const [mode,amount,credits,bonus] of [['package','4.99',500,50],['custom','5.00',500,0]] as const){
   const body={sku:'credit_topup',client_message_id:randomUUID(),settlement:'external',provider:'nowpayments',
    topup_mode:mode,expected_price:{amount,currency:'USD'},expected_bonus_credits:bonus,
    ...(mode==='package'?{topup_credits:credits}:{topup_payment:{amount,currency:'USD'}})};
   const result=await request(user.key,body);
   assert.equal(result.status,202,JSON.stringify(result.data));
   assert.equal(result.data.status,'pending');
   assert.deepEqual({currency:lastCheckout.price_currency,amount:Number(lastCheckout.price_amount),fixed:lastCheckout.is_fixed_rate,fee:lastCheckout.is_fee_paid_by_user},
    {currency:'usd',amount:Number(amount),fixed:false,fee:false});
   const [stored]=await db`SELECT t.token,t.amount,t.currency,t.payload_json->>'amount_unit' AS token_unit,
    p.quote->>'amount' AS quoted,p.quote#>>'{payload,amount_unit}' AS quote_unit,p.quote->>'currency' AS quoted_currency
    FROM app_private.web_purchases p JOIN public.interaction_tokens t ON t.token=p.payment_token
    WHERE p.purchase_id=${result.data.purchase_id}`;
   assert.ok(stored);
   assert.deepEqual([stored.amount,stored.currency,stored.token_unit,Number(stored.quoted),stored.quote_unit,stored.quoted_currency],
    [Math.round(Number(amount)*100),'USD','minor',Number(amount),'minor','USD']);
   if(mode==='package'){
    const constraint={code:'23514',constraint_name:'interaction_tokens_invoice_payment_fields_check'};
    await assert.rejects(db`UPDATE public.interaction_tokens SET payment_source='stars' WHERE token=${stored.token}`,constraint);
    await assert.rejects(db`UPDATE public.interaction_tokens SET payload_json=payload_json-'source' WHERE token=${stored.token}`,{code:'23514',constraint_name:'interaction_token_scope'});
    await assert.rejects(db`UPDATE public.interaction_tokens SET currency='USDT',payload_json=payload_json-'amount_unit' WHERE token=${stored.token}`,constraint);
   }
   const event=await invoiceEvent(result.data.purchase_id);
   assert.equal((await ipn({...event,price_currency:'usdt'})).status,409);
   assert.equal((await ipn({...event,price_amount:String(stored.amount)})).status,409);
   assert.equal((await ent(user.key)).data.credit_balance,balance);
   const settled=await ipn(event);
   assert.equal(settled.status,200,JSON.stringify(settled.data));
   assert.equal(settled.data.status,'fulfilled');
   await ipn(event);
   balance+=credits+bonus;
  }
  assert.equal((await ent(user.key)).data.credit_balance,balance);
  const rejected=await request(guest.key,{sku:'credit_test_base',client_message_id:randomUUID(),settlement:'external',provider:'nowpayments'});
  assert.equal(rejected.status,403);
  assert.equal(rejected.data.error,'registration_required');
 });
 await t.test('topup keeps configured Web methods and shows NOWPayments in every locale',async()=>{
  const user=await setup();
  const expectMethods=async(methods:string[])=>{
   const {data}=await http('/web/commerce/catalog',user.key);
   assert.deepEqual(Object.keys(data.credit_topup.quotes),methods);
   assert.deepEqual(data.products.find((item:{sku:string})=>item.sku==='credit_topup').providers,methods);
   assert.deepEqual([...data.providers].sort(),[...methods].sort());
  };
  await expectMethods(['nowpayments']);
  const intent=topup(100);
  const {data:checkout}=await request(user.key,intent);
  assert.equal(checkout.status,'pending');
  await accounts.updateMe(user.user,{language:'ru'});
  await expectMethods(['paymentwings','nowpayments']);
  await accounts.updateMe(user.user,{language:'ar'});
  await expectMethods(['nowpayments']);
  assert.equal((await request(user.key,intent)).data.purchase_id,checkout.purchase_id);
  assert.equal((await http('/web/commerce/purchases/'+checkout.purchase_id,user.key)).data.provider,'nowpayments');
  const explicit=await request(user.key,topup(100));
  assert.equal(explicit.status,202);
  assert.equal(explicit.data.provider,'nowpayments');
  assert.notEqual(explicit.data.purchase_id,checkout.purchase_id);
  const paid=await ipn(await invoiceEvent(checkout.purchase_id));
  assert.equal(paid.status,200);assert.equal(paid.data.status,'fulfilled');
  assert.equal((await ent(user.key)).data.credit_balance,300);
 });
 await t.test('stale action price under account lock is rejected before debit',async()=>{
  const {buildWebQuote,purchaseFingerprint}=await import('../src/modules/commerce/webPurchases.js');
  const input={sku:'credit_test_base',client_message_id:randomUUID(),settlement:'credits' as const,expected_price:{amount:'70',currency:'CRD'}};
  const quote=await buildWebQuote(repo,(_user,chat)=>decisions.webProductPlans(chat),owner.user,input);
  const plan=config.MEDIA_SUBSCRIPTION_PLANS_JSON.find(p=>p.sku===input.sku)!;
  const old=plan.amount_crd;
  try {
   plan.amount_crd=40;
   await assert.rejects(repo.createOrGet(owner.user,input.client_message_id,purchaseFingerprint(input,quote),quote,'credits',owner.id),{code:'price_changed'});
   assert.equal(await repo.findByClient(owner.user,input.client_message_id),null);
   assert.equal((await ent(owner.key)).data.credit_balance,200);
  }finally{plan.amount_crd=old;}
 });
 await t.test('exact fiat quote, independent orders, signed full payment, frozen bonus and receipt replay',async()=>{
  const maximum=await request(owner.key,topup(10000));
  assert.equal(maximum.status,202);
  assert.equal(maximum.data.price.amount,'100');
  assert.equal(maximum.data.base_credits,10000);
  assert.equal((await request(owner.key,{...topup(100),settlement:'credits'})).status,400);
  const before=creates;
  for(const bad of [0,99,10001,2.5]) assert.equal((await request(owner.key,topup(bad))).status,400);
  assert.equal((await request(owner.key,{...topup(499),provider:'constructor'})).status,400);
  assert.equal((await request(owner.key,{...topup(499),expected_bonus_credits:50})).data.error,'price_changed');
  const input=topup(500);
  const first=await request(owner.key,input);
  assert.equal(first.status,202,JSON.stringify(first));assert.equal(first.data.status,'pending');
  assert.equal(first.data.price.amount,'4.99');assert.equal(first.data.base_credits,500);assert.equal(first.data.bonus_credits,50);
  const order=first.data.purchase_id;
  assert.equal((await request(owner.key,input)).data.purchase_id,order);
  assert.equal((await request(owner.key,{...input,topup_credits:499})).status,409);
  const another=await request(owner.key,topup(500));assert.notEqual(another.data.purchase_id,order);assert.equal(creates-before,2);
  assert.equal((await http('/web/commerce/purchases/'+order,guest.key)).status,404);
  const facts=await invoiceEvent(order);
  for (const mismatch of [{price_amount:'4.98'},{price_currency:'eur'},{invoice_id:'999000000'},{order_id:another.data.purchase_id}]) {
   assert.equal((await ipn({...facts,...mismatch})).status,409);
  }
  assert.equal((await attempts(order)).size,0);
  assert.equal((await finance(order)).external_payment_id,null);
  assert.equal((await finance(order)).token_payment_id,null);
  assert.deepEqual(await movements(order),[]);
  assert.equal((await ipn({...facts,actually_paid:'0.09'})).status,200);
  const alternate=new NowPaymentsProvider({apiKey:'fixture',ipnSecret:secret,apiBaseUrl:'https://sandbox.fixture.invalid',
   callbackUrl:'https://fixture.invalid/ipn',successUrl:'https://fixture.invalid/ok',cancelUrl:'https://fixture.invalid/cancel'});
  const {notification}=await import('../src/modules/commerce/webPurchases.js');
  const signature=createHmac('sha512',secret).update(canonicalNowPaymentsJson(facts)).digest('hex');
  await assert.rejects(notification(repo,new PaymentProviderRegistry([alternate]),provider.id,JSON.stringify(facts),signature),{code:'provider_environment_mismatch'});
  for(const payment_status of ['partially_paid','expired'])assert.equal((await ipn({...facts,payment_status})).status,200);
  assert.equal((await ent(owner.key)).data.credit_balance,200);
  const savedPackages=config.webCredits.packages;
  config.webCredits.packages=savedPackages.map(pack=>pack.credits===500?{...pack,USD:475,bonus:60}:pack);
  try {
   const retry=await request(owner.key,input);
   assert.equal(retry.data.purchase_id,order);
   assert.deepEqual([retry.data.price.amount,retry.data.bonus_credits],['4.99',50]);
   const providerCalls=creates;
   const staleInput=topup(500);
   const stale=await request(owner.key,staleInput);
   assert.equal(stale.data.error,'price_changed');
   assert.equal(creates,providerCalls);
   assert.equal(await repo.findByClient(owner.user,staleInput.client_message_id),null);
   config.webCredits.enabled=false;
   for(const event of await Promise.all([ipn(facts),ipn(facts)]))assert.equal(event.status,200,JSON.stringify(event));
  }finally{config.webCredits.enabled=true;config.webCredits.packages=savedPackages;}
  assert.equal((await ent(owner.key)).data.credit_balance,750);
  assert.equal((await http('/web/commerce/purchases/'+order,owner.key)).data.status,'fulfilled');
  const token=await db.unsafe('SELECT t.amount,t.currency,t.status FROM public.interaction_tokens t JOIN app_private.web_purchases p ON p.payment_token=t.token WHERE purchase_id=$1',[order]);
  assert.deepEqual([token[0]!.amount,token[0]!.currency,token[0]!.status],[499,'USD','fulfilled']);
  const plan=config.MEDIA_SUBSCRIPTION_PLANS_JSON.find(plan=>plan.sku==='credit_test_base')!;
  const old=plan.amount_crd;
  // Spend more than the registration grant so a refund cannot reclaim the full top-up.
  plan.amount_crd=230;
  const purchase=spend(plan.sku,230);
  try {
   const paid=await request(owner.key,purchase);
   assert.equal(paid.data.status,'fulfilled',JSON.stringify(paid));assert.equal(paid.data.checkout_url,null);
   plan.amount_crd=250;
   assert.equal((await request(owner.key,purchase)).data.purchase_id,paid.data.purchase_id);
  }finally{plan.amount_crd=old;}
  assert.equal((await ent(owner.key)).data.credit_balance,520);
  const refund={...facts,payment_status:'refunded'};
  assert.equal((await ipn(refund)).status,200);
  assert.equal((await ipn(facts)).status,200);
  assert.equal((await ent(owner.key)).data.credit_hold,true);
  assert.equal((await request(owner.key,spend())).status,409);
  assert.equal((await ent(owner.key)).data.credit_balance,520);
 });
 await t.test('PaymentWings observation stays pending; authentic Platega callback settles a bound RUB order',async()=>{
  const user=await setup();
  const pw=await request(user.key,{...topup(499),provider:'paymentwings'});assert.equal(pw.status,202,JSON.stringify(pw));
  const payment=await repo.getById(pw.data.purchase_id);assert.ok(payment?.external_payment_id);
  const txn=payment.external_payment_id,timestamp=1700000000;
  const observed=await http('/web/commerce/paymentwings/webhook','',{txn,timestamp,status:'COMPLETED',metadata:payment.purchase_id,
   signature:createHash('md5').update(txn+'|'+timestamp+'|test-hook').digest('hex')});
  assert.equal(observed.status,200,JSON.stringify(observed));assert.equal(observed.data.status,'pending');
  assert.equal((await http('/web/commerce/purchases/'+payment.purchase_id,user.key)).data.review_required,true);
  assert.equal((await ent(user.key)).data.credit_balance,200);
  const rub=await request(user.key,{...topup(101),provider:'sbp',expected_price:{amount:'81',currency:'RUB'}});
  const order=await repo.getById(rub.data.purchase_id);assert.ok(order?.external_payment_id);
  const callback=async(status:string)=>fetch(address+'/web/commerce/sbp/webhook',{method:'POST',headers:{'content-type':'application/json','x-merchantid':'fixture-merchant','x-secret':'fixture-secret'},
    body:JSON.stringify({status,id:order.external_payment_id,payload:order.payment_token,amount:81,currency:'RUB',paymentMethod:2})});
  for(const state of ['PENDING','CONFIRMED','CONFIRMED'])assert.equal((await callback(state)).status,200);
  assert.equal((await ent(user.key)).data.credit_balance,301);
  assert.equal((await callback('DISPUTED')).status,200);
  assert.equal((await ent(user.key)).data.credit_hold,true);
  assert.equal((await callback('CONFIRMED')).status,200);assert.equal((await ent(user.key)).data.credit_hold,true);
 });
 await t.test('two concurrent independent subscription spends share one real balance',async()=>{
  const old=config.webCredits.registrationReward;
  config.webCredits.registrationReward=100;
  try {
   const user=await setup();
   const results=await Promise.all([request(user.key,spend()),request(user.key,spend('credit_test_other',60))]);
   assert.deepEqual(results.map(x=>x.status).sort(),[202,402]);
   const remaining=(await ent(user.key)).data.credit_balance;
   assert.ok(remaining===30||remaining===40);
   const [row]=await db.unsafe("SELECT count(*)::int AS n FROM app_private.credit_ledger WHERE user_id=$1 AND reason='spend'",[user.user]);
   assert.equal(row!.n,1);
  }finally{config.webCredits.registrationReward=old;}
 });
 await t.test('one hosted invoice accepts independent attempts and retains the first full payment as proof',async()=>{
  const user=await setup();
  const created=await request(user.key,{sku:'credit_topup',client_message_id:randomUUID(),settlement:'external',
   provider:'nowpayments',topup_mode:'custom',topup_payment:{amount:'10',currency:'USD'},
   expected_price:{amount:'10',currency:'USD'},expected_bonus_credits:0});
  assert.equal(created.status,202,JSON.stringify(created));
  const waiting=await invoiceEvent(created.data.purchase_id),finished=secondAttempt(waiting);
  const id=waiting.order_id;
  const receive={...finished,pay_amount:'9.987689',actually_paid:'10',pay_currency:'usdt'};
  assert.equal((await ipn({...waiting,payment_status:'waiting',actually_paid:'0'})).status,200);
  const unpaid=await finance(id);
  assert.deepEqual([unpaid.status,unpaid.external_payment_id,unpaid.token_status,unpaid.token_payment_id,unpaid.provider_data],
   ['pending',null,'active',null,null]);
  assert.equal((await ipn(receive)).data.status,'fulfilled');
  for(const payment_status of ['waiting','partially_paid','failed','expired','finished']){
   assert.equal((await ipn(payment_status==='finished'?receive:{...receive,payment_status,actually_paid:'0'})).status,200);
  }
  const paid=await finance(id),state=await attempts(id);
  assert.deepEqual([paid.status,paid.external_payment_id,paid.token_status,paid.token_payment_id],
   ['fulfilled',receive.payment_id,'fulfilled',receive.payment_id]);
  assert.equal(paid.provider_data.external_payment_id,receive.payment_id);
  assert.deepEqual([paid.provider_data.pay_amount,paid.provider_data.paid_amount],['9.987689','10']);
  assert.equal(state.get(waiting.payment_id)?.status,'pending');
  assert.equal(state.get(receive.payment_id)?.status,'paid');
  assert.equal(state.get(receive.payment_id)?.provider_data.received.paid_amount,'10');
  assert.deepEqual(await movements(id),[{reason:'topup',amount:1000}]);
  assert.equal((await ent(user.key)).data.credit_balance,1200);
 });
 await t.test('NOWPayments top-ups apply exactly two percent to finished payments with decimal precision',async()=>{
  const user=await setup();
  for(const [payment_status,pay_amount,actually_paid,grant] of [
   ['finished','10','10.01',true],
   ['finished','10','10',true],
   ['finished','10','9.90',true],
   ['finished','10','9.80',true],
   ['finished','10','9.799999',false],
   ['finished','10','9.79',false],
   ['finished','10','0',false],
   ['partially_paid','10','9.99',false],
   ['confirmed','10','10',false],
   ['finished','0','10',false],
   ['finished','10.000000000000000001','9.80000000000000000098',true],
   ['finished','10.000000000000000001','9.80000000000000000097',false],
  ] as const){
   const facts=await openTopup(user.key,500),id=facts.order_id;
   const quote=(await repo.getById(id))?.quote;
   const event={...facts,payment_status,pay_amount,actually_paid,pay_currency:'usdt'};
   const verified=provider.verifyNotification(JSON.stringify(event),signature(event));
   const response=await ipn(event);
   assert.equal(response.status,200,JSON.stringify(response));
   assert.equal(response.data.status,grant?'fulfilled':'pending',JSON.stringify(event));
   const order=await finance(id),attempt=(await attempts(id)).get(facts.payment_id);
   assert.deepEqual((await repo.getById(id))?.quote,quote);
   assert.deepEqual([order.external_payment_id,order.token_payment_id,order.token_status],
    grant?[facts.payment_id,facts.payment_id,'fulfilled']:[null,null,'active']);
   const expectedEvidence={...verified,status:grant?'paid':verified.status};
   assert.deepEqual(attempt?.provider_data.observation,expectedEvidence);
   assert.deepEqual(order.provider_data,grant?expectedEvidence:null);
   assert.deepEqual(await movements(id),grant?[{reason:'bonus',amount:50},{reason:'topup',amount:500}]:[]);
  }
  assert.equal((await ent(user.key)).data.credit_balance,200+5*550);
 });
 await t.test('a known 2 percent underpayment credits once across concurrent IPNs and can be refunded',async()=>{
  const user=await setup(),facts=await openTopup(user.key,500),id=facts.order_id;
  const event={...facts,pay_amount:'10',actually_paid:'9.80'};
  assert.equal((await ipn({...event,payment_status:'waiting',actually_paid:'0'})).data.status,'pending');
  for(const result of await Promise.all([ipn(event),ipn(event),ipn(event)]))
   assert.equal(result.data.status,'fulfilled',JSON.stringify(result));
  assert.deepEqual(await movements(id),[{reason:'bonus',amount:50},{reason:'topup',amount:500}]);
  assert.equal((await ent(user.key)).data.credit_balance,750);
  const refund={...event,payment_status:'refunded'};
  for(const result of await Promise.all([ipn(refund),ipn(refund)]))assert.equal(result.status,200);
  assert.equal((await ipn(event)).data.status,'fulfilled');
  const order=await finance(id);
  assert.equal(order.credit_review,'reversed');assert.equal(order.provider_data.paid_amount,'9.8');
  assert.equal((await attempts(id)).get(facts.payment_id)?.status,'refunded');
  assert.deepEqual(await movements(id),[{reason:'bonus',amount:50},{reason:'reversal',amount:-500},
   {reason:'reversal',amount:-50},{reason:'review',amount:0},{reason:'topup',amount:500}]);
  assert.equal((await ent(user.key)).data.credit_balance,200);
 });
 await t.test('an unpaid legacy ID can be replaced atomically, and a mismatched token leaves all evidence unchanged',async()=>{
  const user=await setup(),old=await openTopup(user.key),winner=secondAttempt(old),id=old.order_id;
  const waiting={...old,payment_status:'waiting',actually_paid:'0'};
  const proof=provider.verifyNotification(JSON.stringify(waiting),signature(waiting));
  await db`UPDATE app_private.web_purchases SET external_payment_id=${old.payment_id},provider_data=${db.json(proof)} WHERE purchase_id=${id}`;
  await db`UPDATE public.interaction_tokens SET external_payment_id='777000999'
   WHERE token=(SELECT payment_token FROM app_private.web_purchases WHERE purchase_id=${id})`;
  const before=await finance(id);
  const rejected=await ipn(winner);
  assert.equal(rejected.status,409);assert.equal(rejected.data.error,'payment_confirmation_conflict');
  assert.deepEqual(await finance(id),before);assert.equal((await attempts(id)).size,0);
  assert.deepEqual(await movements(id),[]);
  await db`UPDATE public.interaction_tokens SET external_payment_id=${old.payment_id}
   WHERE token=(SELECT payment_token FROM app_private.web_purchases WHERE purchase_id=${id})`;
  assert.equal((await ipn(winner)).data.status,'fulfilled');
  const after=await finance(id);
  assert.deepEqual([after.external_payment_id,after.token_payment_id,after.provider_data.external_payment_id],
   [winner.payment_id,winner.payment_id,winner.payment_id]);
  const provisional=(await attempts(id)).get(old.payment_id);
  assert.equal(provisional?.status,'pending');assert.ok(provisional?.invoice_verified_at);
  assert.equal(provisional?.provider_data.observation.raw_status,'waiting');
  assert.deepEqual(await movements(id),[{reason:'topup',amount:100}]);
 });
 await t.test('failed and expired attempts remain eligible for later full payment',async()=>{
  const user=await setup();
  for(const payment_status of ['failed','expired']){
   const facts=await openTopup(user.key);
   assert.equal((await ipn({...facts,payment_status})).status,200);
   assert.equal((await attempts(facts.order_id)).get(facts.payment_id)?.status,payment_status);
   assert.equal((await finance(facts.order_id)).status,'pending');
   assert.equal((await ipn(facts)).data.status,'fulfilled');
   assert.deepEqual(await movements(facts.order_id),[{reason:'topup',amount:100}]);
  }
 });
 await t.test('concurrent full payments preserve one credit grant and journal additional funds for review',async()=>{
  const user=await setup(),first=await openTopup(user.key),second=secondAttempt(first),partial=secondAttempt(first);
  const id=first.order_id;
  assert.equal((await ipn({...partial,payment_status:'partially_paid',actually_paid:'0.04'})).status,200);
  await ipn({...partial,payment_status:'waiting',actually_paid:'0'});
  const results=await Promise.all([ipn(first),ipn(second)]);
  for(const response of results)assert.equal(response.status,200,JSON.stringify(response));
  const paid=await finance(id),state=await attempts(id);
  const winner=paid.external_payment_id;
  assert.ok([first.payment_id,second.payment_id].includes(winner));
  assert.equal(paid.token_payment_id,winner);assert.equal(paid.provider_data.external_payment_id,winner);
  assert.equal(paid.credit_review,null);assert.equal(paid.error_code,null);
  const extra=state.get(winner===first.payment_id?second.payment_id:first.payment_id);
  assert.equal(extra?.status,'paid');assert.equal(extra?.review_reason,'additional_payment');
  assert.equal(extra?.provider_data.received.status,'paid');
  const extraPartial=state.get(partial.payment_id);
  assert.equal(extraPartial?.status,'partial');assert.equal(extraPartial?.review_reason,'additional_partial_payment');
  assert.equal(extraPartial?.provider_data.received.paid_amount,'0.04');
  assert.deepEqual(await movements(id),[{reason:'topup',amount:100}]);
 });
 await t.test('refund of the winning payment fences fulfillment and reverses a granted top-up only once',async()=>{
  for(const fulfilled of [false,true]){
   const user=await setup(),winner=await openTopup(user.key),id=winner.order_id;
   if(fulfilled)assert.equal((await ipn(winner)).data.status,'fulfilled');
   else{
    const verified=provider.verifyNotification(JSON.stringify(winner),signature(winner));
    assert.equal((await repo.confirmVerified(id,verified)).status,'paid');
    assert.deepEqual(await movements(id),[]);
   }
   const refund={...winner,payment_status:'refunded'};
   for(const event of [refund,refund,winner,secondAttempt(winner)])assert.equal((await ipn(event)).status,200);
   const order=await finance(id),state=await attempts(id);
   assert.deepEqual([order.external_payment_id,order.token_payment_id,order.provider_data.status],
    [winner.payment_id,winner.payment_id,'paid']);
   assert.equal(order.credit_review,fulfilled?'reversed':'blocked_before_grant');
   assert.equal(state.get(winner.payment_id)?.status,'refunded');
   assert.equal(state.get(winner.payment_id)?.provider_data.refund.status,'refunded');
   assert.equal(state.get(winner.payment_id)?.provider_data.received.status,'paid');
   assert.ok([...state.values()].some(row=>row.review_reason==='additional_payment'));
   assert.deepEqual(await movements(id),fulfilled?[{reason:'reversal',amount:-100},{reason:'review',amount:0},{reason:'topup',amount:100}]:
    [{reason:'review',amount:0}]);
   assert.equal((await ent(user.key)).data.credit_balance,200);
  }
 });
 await t.test('refund of a different attempt permits an independent payment and cannot revoke its credits',async()=>{
  const user=await setup(),refunded=await openTopup(user.key),winner=secondAttempt(refunded),id=winner.order_id;
  const refund={...refunded,payment_status:'refunded'};
  for(const event of [refund,refunded]){
   assert.equal((await ipn(event)).data.status,'pending');
   assert.deepEqual(await movements(id),[]);
  }
  assert.equal((await attempts(id)).get(refunded.payment_id)?.status,'refunded');
  assert.equal((await ipn(winner)).data.status,'fulfilled');
  assert.equal((await ipn(refund)).data.status,'fulfilled');
  assert.equal((await ipn(refunded)).data.status,'fulfilled');
  assert.equal((await attempts(id)).get(refunded.payment_id)?.status,'refunded');
  assert.equal((await finance(id)).credit_review,null);
  assert.equal((await finance(id)).external_payment_id,winner.payment_id);
  assert.deepEqual(await movements(id),[{reason:'topup',amount:100}]);
  assert.equal((await ent(user.key)).data.credit_balance,300);
 });
 await t.test('a payment ID can only belong to one invoice, including legacy NOWPayments subscriptions',async()=>{
  const user=await setup(),first=await openTopup(user.key),other=await openTopup(user.key);
  assert.equal((await http('/web/commerce/nowpayments/ipn','',first,'0'.repeat(128))).status,401);
  const before=await finance(other.order_id);
  assert.equal((await ipn({...first,invoice_id:undefined})).status,409);
  assert.equal((await ipn({...first,payment_status:'waiting'})).status,200);
  const conflict=await ipn({...other,payment_id:first.payment_id});
  assert.equal(conflict.status,409);assert.equal(conflict.data.error,'provider_binding_conflict');
  assert.deepEqual(await finance(other.order_id),before);
  assert.equal((await attempts(other.order_id)).size,0);assert.deepEqual(await movements(other.order_id),[]);

  const subscription=await request(user.key,{sku:'credit_test_base',client_message_id:randomUUID(),settlement:'external',
   provider:'nowpayments',expected_price:{amount:'99',currency:'RUB'}});
  assert.equal(subscription.status,202,JSON.stringify(subscription));
  const payment={...await invoiceEvent(subscription.data.purchase_id),pay_amount:'10',actually_paid:'10'};
  assert.equal((await ipn({...payment,payment_id:first.payment_id})).status,409);
  assert.equal((await ipn({...payment,actually_paid:'9.8'})).data.status,'pending');
  assert.equal((await finance(payment.order_id)).token_status,'active');
  assert.equal((await ipn(payment)).data.status,'fulfilled');
  assert.equal((await attempts(payment.order_id)).size,0);
  assert.equal((await ipn({...other,payment_id:payment.payment_id})).status,409);
 });
 await t.test('status checks are spaced and visit known attempts, verifying invoice ownership with or without an ID',async()=>{
  const user=await setup(),unverified=await openTopup(user.key),different=secondAttempt(unverified),winner=secondAttempt(unverified);
  const id=unverified.order_id;
  // This is the migration shape for a historical ID without sufficient stored proof.
  await db`INSERT INTO app_private.web_payment_attempts
   (purchase_id,provider,external_invoice_id,external_payment_id,status,provider_data,created_at)
   VALUES(${id},'nowpayments',${unverified.invoice_id},${unverified.payment_id},'pending','{}',now()-interval '1 minute')`;
  await ipn({...different,payment_status:'failed',actually_paid:'0'});
  await ipn({...winner,payment_status:'expired',actually_paid:'0'});
  statusResponses.set(unverified.payment_id,{...unverified,invoice_id:undefined});
  statusResponses.set(different.payment_id,{...different,invoice_id:'900000000'});
  statusResponses.set(winner.payment_id,{...winner,invoice_id:undefined});
  const advance=()=>db`UPDATE app_private.web_payment_attempts SET last_checked_at=last_checked_at-interval '31 seconds' WHERE purchase_id=${id}`;
  const initial=statusChecks.length;
  const concurrent=await Promise.all([purchaseStatus(user.key,id),purchaseStatus(user.key,id)]);
  assert.deepEqual(concurrent.map(result=>result.status).sort(),[200,409]);
  assert.deepEqual(statusChecks.slice(initial),[unverified.payment_id]);
  assert.equal((await attempts(id)).get(unverified.payment_id)?.invoice_verified_at,null);
  await advance();
  assert.equal((await purchaseStatus(user.key,id)).status,409);
  assert.deepEqual(await movements(id),[]);
  await advance();
  assert.equal((await purchaseStatus(user.key,id)).data.status,'fulfilled');
  assert.deepEqual(statusChecks.slice(initial),[unverified.payment_id,different.payment_id,winner.payment_id]);
  assert.equal((await finance(id)).provider_data.external_invoice_id,null);
  assert.deepEqual(await movements(id),[{reason:'topup',amount:100}]);
 });
});
