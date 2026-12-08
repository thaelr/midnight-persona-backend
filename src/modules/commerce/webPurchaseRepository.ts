import { createHash, randomUUID } from 'node:crypto';
import {sql,queryRows as r,toIsoTimestamp as iso} from '../../db.js';
import {loadSceneAccessStatus,loadFreeCredits,activateSubscription,activateSceneAccess} from '../access/accessRepository.js';
import {MediaEventRepository} from '../media/mediaEventRepository.js';
import { compareDecimals, normalizeDecimal, type ProviderCheckout, type ProviderPayment } from '../../payments/providers.js';
import {MediaCommerceRepository} from '../../application/mediaCommerceRepository.js';
import {resolveWebProductPlans,webProductPrice} from '../products/webProductPlans.js';
import {invoiceAmount,topupQuote,type TopupMode} from '../products/creditPricing.js';
import {verifiedMethods} from '../accounts/verifiedIdentity.js';
import {WebError,InsufficientCreditsError,type WebIdentity} from '../../web/types.js';
import type {WebCommerceContext,WebCommerceQuote,WebPurchase,WebMediaOffer} from '../../web/commerceTypes.js';
export type {WebCommerceContext,WebCommerceQuote,WebPurchase,WebMediaOffer,Purchase} from '../../web/commerceTypes.js';
import {loadWebCommerceContext} from '../chats/webCommerceContext.js';
import {isNowPaymentsTopupInvoice,purchaseReviewReasons,requiresPurchaseReview} from './webPurchases.js';
import {baseConflictsWithFull,activeSubscriptionPlan,eligibleWebUpgrade} from '../access/webUpgradeEligibility.js';
import {hasSceneAccess,hasVideoAccess,hasVideoGift} from '../access/actionEligibility.js';
import {getEntitlements,hasSceneFeatureGift,freeFeatureReceipt,findFreeFeature,redeemFreeFeature,unlockFree,isUnlocked} from '../access/webEntitlements.js';
import {recordOffer,getOffer,getOffers,gallery} from '../media/webMediaRepository.js';
type DB=Pick<typeof sql,'unsafe'>;
import { WebVideoAccess } from '../media/webVideoAccess.js';
import { VideoCommerceRepository } from '../media/videoRepository.js';
import { resolveVideoPassPlan } from '../products/plans.js';
import { config } from '../../config.js';
import {WebPhotoPanels} from '../media/webPhotoPanels.js';

type Row = Record<string,any>;
const asPurchase = (row:Row):WebPurchase => ({
 ...row,chat_id:row.chat_id==null?null:Number(row.chat_id),created_at:iso(row.created_at)!,updated_at:iso(row.updated_at)!,
 expires_at:iso(row.expires_at),external_id:row.external_kind==='invoice'?row.external_invoice_id:row.external_payment_id,
} as WebPurchase);

type AttemptStatus=Exclude<ProviderPayment['status'],'review'>;
type AttemptEvidence={observation?:ProviderPayment;received?:ProviderPayment;refund?:ProviderPayment};
type PaymentAttempt={purchase_id:string;external_invoice_id:string;invoice_verified_at:Date|null;status:AttemptStatus;provider_data:AttemptEvidence};

function attemptStatus(previous:AttemptStatus|undefined,incoming:AttemptStatus):AttemptStatus{
 if(previous==='refunded'||incoming==='refunded')return 'refunded';
 if(previous==='paid'||incoming==='paid')return 'paid';
 return incoming==='pending'&&previous?previous:incoming;
}

function receivedFullAmount(payment:ProviderPayment,nowPaymentsTopup:boolean){
 const {pay_amount:expected,paid_amount:received}=payment;
 if(expected==null||received==null||compareDecimals(expected,'0')<=0)return false;
 if(!nowPaymentsTopup)return compareDecimals(received,expected)>=0;
 if(payment.raw_status!=='finished')return false;

 const [expectedWhole,expectedFraction='']=normalizeDecimal(expected).split('.');
 const [receivedWhole,receivedFraction='']=normalizeDecimal(received).split('.');
 const scale=Math.max(expectedFraction.length,receivedFraction.length);
 const expectedUnits=BigInt(expectedWhole!+expectedFraction.padEnd(scale,'0'));
 const receivedUnits=BigInt(receivedWhole!+receivedFraction.padEnd(scale,'0'));
 return receivedUnits*100n>=expectedUnits*98n;
}

function confirmPaymentAmount(payment:ProviderPayment,nowPaymentsTopup:boolean):ProviderPayment{
 const eligiblePartial=nowPaymentsTopup&&payment.status==='partial';
 if(payment.status!=='paid'&&!eligiblePartial)return payment;
 if(receivedFullAmount(payment,nowPaymentsTopup))return eligiblePartial?{...payment,status:'paid'}:payment;
 if(payment.status==='paid')throw new WebError(409,'insufficient_provider_payment');
 return payment;
}

function attemptEvidence(previous:PaymentAttempt|undefined,payment:ProviderPayment,status:AttemptStatus):AttemptEvidence{
 const evidence={...previous?.provider_data};
 if(status===payment.status && (payment.raw_status!=='waiting'||!evidence.observation))
  evidence.observation=payment;
 if(payment.status==='refunded'){
  evidence.refund??=payment;
 }else if(payment.paid_amount!=null && compareDecimals(payment.paid_amount,'0')>0){
  const saved=evidence.received;
  if(!saved || (saved.status!=='paid' && (payment.status==='paid' ||
    (payment.pay_currency===saved.pay_currency && compareDecimals(payment.paid_amount,saved.paid_amount??'0')>0))))
   evidence.received=payment;
 }
 return evidence;
}

export class WebCommerceRepository {
 readonly videos: WebVideoAccess;
 readonly photoPanels:WebPhotoPanels;
  readonly getEntitlements: (userId:string)=>ReturnType<typeof getEntitlements>;
 readonly findFreeFeature:(userId:string,clientId:string,identity:string)=>ReturnType<typeof findFreeFeature>;
 readonly redeemFreeFeature: (userId:string,quote:WebCommerceQuote,clientId:string,identity:string)=>ReturnType<typeof redeemFreeFeature>;
 readonly unlockFree: (userId:string,code:string,mediaId:string,quote?:WebCommerceQuote)=>ReturnType<typeof unlockFree>;
 readonly recordOffer: (userId:string,code:string,offer:{media_id:string;sku:string;media_signature:string;panel_id?:number;scene_session_id?:string|null;turn_no?:number;scene_turn_no?:number|null;price?:{amount:string;currency:string}|null;price_required?:number;debounce_revision?:number})=>ReturnType<typeof recordOffer>;
 readonly getOffer: (userId:string,code:string,mediaId:string)=>ReturnType<typeof getOffer>;
 readonly getOffers: (userId:string,code:string,mediaIds:string[])=>ReturnType<typeof getOffers>;
 readonly gallery: (userId:string,code:string)=>ReturnType<typeof gallery>;
 constructor(private readonly query:typeof sql=sql,videos?:WebVideoAccess){this.videos=videos??new WebVideoAccess(query);this.photoPanels=new WebPhotoPanels(query);
  this.getEntitlements=getEntitlements.bind(null,query);
  this.findFreeFeature=findFreeFeature.bind(null,query);
  this.redeemFreeFeature=redeemFreeFeature.bind(null,query,this.videos);
  this.unlockFree=unlockFree.bind(null,query);
  this.recordOffer=recordOffer.bind(null,query);
  this.getOffer=getOffer.bind(null,query);
  this.getOffers=getOffers.bind(null,query);
  this.gallery=gallery.bind(null,query,this.videos);
 }
 private async lockPurchaseChat(db:DB,id:string){
  // Telegram's existing shared ledger locks chat first. Account-only invoices
  // have no chat row; both paths serialize entitlement updates on their owner.
  await r(db,"SELECT c.chat_id FROM public.chat_state c JOIN app_private.web_purchases p ON p.chat_id=c.chat_id WHERE p.purchase_id=$1::uuid FOR UPDATE OF c",[id]);
  await r(db,"SELECT app_private.lock_account_owner(p.user_id) FROM app_private.web_purchases p WHERE p.purchase_id=$1::uuid",[id]);
 }
 private async holdBaseDuringFull(db:DB,purchase:Row):Promise<boolean>{
  if(!baseConflictsWithFull(purchase.quote.payload?.subscription_tier,(await getEntitlements(db,purchase.user_id)).full_active))return false;
  const [admitted]=await r(db,'SELECT app_private.can_queue_base($1) AS independent',[purchase.payment_token]);
  return admitted?.independent!==true;
 }
 private async recoverCreationLeases(userId?:string,id?:string){
  const expired=await r(this.query,"SELECT purchase_id FROM app_private.web_purchases WHERE status='creating' AND creation_started_at<clock_timestamp()-interval '2 minutes' AND ($1::varchar IS NULL OR app_private.account_owner(user_id)=$1) AND ($2::uuid IS NULL OR purchase_id=$2::uuid) ORDER BY chat_id,purchase_id LIMIT 100",[userId??null,id??null]);
  for(const p of expired)await this.query.begin(async tx=>{await this.lockPurchaseChat(tx,p.purchase_id);await r(tx,"UPDATE app_private.web_purchases SET status='creation_uncertain',error_code='creation_lease_expired',updated_at=clock_timestamp() WHERE purchase_id=$1::uuid AND status='creating' AND creation_started_at<clock_timestamp()-interval '2 minutes'",[p.purchase_id]);});
 }
 async getContext(userId:string,code:string){return loadWebCommerceContext(this.query,userId,code);}
 async getOwned(userId:string,id:string):Promise<WebPurchase>{await this.recoverCreationLeases(userId,id);const row=(await r(this.query,"SELECT * FROM app_private.web_purchases WHERE app_private.account_owner(user_id)=$1 AND purchase_id=$2::uuid",[userId,id]))[0];if(!row)throw new WebError(404,'purchase_not_found');return asPurchase(row);}
 async getById(id:string):Promise<WebPurchase|null>{const row=(await r(this.query,"SELECT * FROM app_private.web_purchases WHERE purchase_id=$1::uuid",[id]))[0];return row?asPurchase(row):null;}
 async pendingFulfillments(limit=50):Promise<WebPurchase[]>{await this.recoverCreationLeases();return (await r(this.query,"SELECT * FROM app_private.web_purchases WHERE status IN ('paid','fulfillment_pending') AND COALESCE(error_code,'') <> ALL($2::text[]) ORDER BY updated_at LIMIT $1",[Math.min(100,Math.max(1,limit)),purchaseReviewReasons])).map(asPurchase);}
 private async purchaseForClient(db:DB,userId:string,clientId:string):Promise<Row|null>{
  const found=await r(db,`SELECT p.* FROM app_private.web_purchases p
   JOIN public.interaction_tokens t ON t.token=p.payment_token
   WHERE app_private.account_owner(p.user_id)=$1 AND (p.client_id=$2 OR t.payload_json->'web_client_ids' ? $2)
   ORDER BY p.purchase_id LIMIT 2`,[userId,clientId]);
  if(found.length>1)throw new WebError(409,'idempotency_conflict');
  return found[0]??null;
 }
 async findByClient(userId:string,clientId:string):Promise<WebPurchase|null>{
  const row=await this.purchaseForClient(this.query,userId,clientId);
  return row?asPurchase(row):null;
 }
 async getByProviderExternal(provider:string,id:string):Promise<WebPurchase|null>{const row=(await r(this.query,"SELECT * FROM app_private.web_purchases WHERE provider=$1 AND (external_payment_id=$2 OR external_invoice_id=$2)",[provider,id]))[0];return row?asPurchase(row):null;}

 async creditState(userId:string,identity?:WebIdentity){
  if(!verifiedMethods(identity).length)return {balance:0,held:false};
  return this.query.begin(async tx=>{
   await r(tx,'SELECT user_id FROM public.users WHERE user_id=$1 FOR SHARE',[userId]);
   await this.requireOwner(tx,userId,identity);
   const [state]=await r(tx,'SELECT balance::text,held FROM app_private.credit_state($1::varchar)',[userId]);
   const balance=Number(state?.balance);
   if(!Number.isSafeInteger(balance)||balance<0)throw new WebError(500,'invalid_credit_balance');
   return {balance,held:state?.held===true};
  });
 }
 private async requireOwner(tx:DB,userId:string,identity?:WebIdentity){
  if(!identity || !verifiedMethods(identity).length)throw new WebError(403,'registration_required');
  const [owner]=await r(tx,"SELECT 1 FROM public.user_identities WHERE provider='supabase' AND external_id=$1 AND user_id=$2",[identity.auth_user_id,userId]);
  if(!owner)throw new WebError(409,'credit_account_conflict');
 }
 async recordProviderObservation(provider:string,externalId:string,env:string):Promise<WebPurchase>{
  const [row]=await r(this.query,`UPDATE app_private.web_purchases SET error_code='payment_proof_required',updated_at=clock_timestamp()
   WHERE provider=$1 AND external_payment_id=$2 AND quote->>'environment'=$3 AND status IN ('pending','creation_uncertain')
   AND (error_code IS NULL OR error_code='payment_proof_required') RETURNING *`,[provider,externalId,env]);
  if(!row)throw new WebError(409,'provider_binding_conflict');
  return asPurchase(row);
 }
 async createOrGet(userId:string,clientId:string,fingerprint:string,quote:WebCommerceQuote,provider:string,identity?:WebIdentity):Promise<{purchase:WebPurchase;created:boolean}>{
  return this.query.begin(async tx=>{
   await r(tx,"SELECT pg_advisory_xact_lock(hashtextextended($1,0))",['web-purchase:'+userId+':'+clientId]);
   if(await freeFeatureReceipt(tx,userId,clientId))throw new WebError(409,'free_feature_fulfilled');
   const old=await this.purchaseForClient(tx,userId,clientId);
   if(old){if(old.fingerprint!==fingerprint||old.provider!==provider||old.quote.video_id!==quote.video_id)throw new WebError(409,'idempotency_conflict');return {purchase:asPurchase(old),created:false};}
   const current=quote.chat_code?await loadWebCommerceContext(tx,userId,quote.chat_code,true):null;
   await r(tx,"SELECT user_id FROM public.users WHERE user_id=$1 FOR UPDATE",[userId]);
   if(!(await r(tx,"SELECT 1 FROM public.user_identities WHERE user_id=$1 AND provider='supabase'",[userId])).length)throw new WebError(401,'account_not_found');
   // Recheck durable aliases after the owner lock: another tab may have
   // attached this client ID and fulfilled the checkout while this call waited.
   const alias=await this.purchaseForClient(tx,userId,clientId);
   if(await freeFeatureReceipt(tx,userId,clientId))throw new WebError(409,'free_feature_fulfilled');
   if(alias){if(alias.fingerprint!==fingerprint||alias.provider!==provider||alias.quote.video_id!==quote.video_id)throw new WebError(409,'idempotency_conflict');return {purchase:asPurchase(alias),created:false};}
   await this.requireOwner(tx,userId,identity);
   if(quote.kind!=='credit_topup'&&quote.kind!=='subscription'&&!current)throw new WebError(400,'chat_required');
   if(current&&(current.chat_id!==quote.chat_id||(quote.kind!=='subscription'&&current.scene_session_id!==quote.scene_session_id)))throw new WebError(409,'stale_scene');
   if(quote.kind==='subscription'){
    const rights=await getEntitlements(tx,userId);
    if(baseConflictsWithFull(quote.payload?.subscription_tier,rights.full_active))throw new WebError(409,'base_unavailable_during_full');
    if(quote.payload?.subscription_change==='upgrade' && (rights.full_active || activeSubscriptionPlan(rights)?.sku!==quote.payload.upgrade_base_sku))
      throw new WebError(409,'upgrade_unavailable');
   }
   // Another tab may have created the same checkout while this one waited.
   const same=quote.kind==='credit_topup'?null:(await r(tx,`SELECT * FROM app_private.web_purchases WHERE app_private.account_owner(user_id)=$1 AND fingerprint=$2 AND provider=$3
    AND ($4::text IS NULL OR (quote->>'video_id'=$4 AND quote->>'scene_session_id'=$5))
    AND ($6::text IS DISTINCT FROM 'fast_scene_skip' OR quote->>'scene_session_id'=$5)
    AND status IN ('created','creating','creation_uncertain','pending','paid','fulfillment_pending') ORDER BY created_at LIMIT 1 FOR UPDATE`,
    [userId,fingerprint,provider,quote.video_id??null,quote.scene_session_id,quote.feature_key??null]))[0];
   if(same){
    await r(tx,"UPDATE public.interaction_tokens SET payload_json=jsonb_set(payload_json,'{web_client_ids}',COALESCE(payload_json->'web_client_ids',jsonb_build_array($2::text))||jsonb_build_array($3::text),true) WHERE token=$1 AND NOT COALESCE(payload_json->'web_client_ids' ? $3,false)",[same.payment_token,same.client_id,clientId]);
    return {purchase:asPurchase(same),created:false};
   }
   if(quote.kind!=='credit_topup'){
    // A pending attempt for the same right must finish before switching rails.
    const [pending]=await r(tx,`SELECT purchase_id FROM app_private.web_purchases WHERE app_private.account_owner(user_id)=$1 AND provider<>$2 AND (provider='credits' OR $8::boolean) AND quote->>'sku'=$3
      AND (quote->>'scene_session_id' IS NOT DISTINCT FROM $4 OR quote->>'kind'='subscription')
      AND quote->>'media_id' IS NOT DISTINCT FROM $5 AND quote->>'video_id' IS NOT DISTINCT FROM $6
      AND COALESCE(quote->'payload'->>'subscription_change','renew')=COALESCE($7::text,'renew')
      AND status IN ('created','creating','creation_uncertain','pending','paid','fulfillment_pending') LIMIT 1`,
      [userId,provider,quote.sku,quote.scene_session_id,quote.media_id??null,quote.video_id??null,quote.payload?.subscription_change??null,!!quote.settlement]);
    if(pending)throw new WebError(409,'purchase_pending');
   }
   const [account]=await r(tx,"SELECT age_confirmed_at,terms_accepted_at FROM public.users WHERE user_id=$1",[userId]);
   if(!account?.age_confirmed_at||!account?.terms_accepted_at)throw new WebError(403,'consent_required');
   if(quote.kind==='feature'&&current){
    
    const state=await loadSceneAccessStatus(tx as unknown as typeof sql,{chat_id:current.chat_id,scene_session_id:current.scene_session_id});
    const credits=await loadFreeCredits(tx as unknown as typeof sql,current.chat_id);
    if(quote.feature_key==='scene_unlock'&&state&&hasSceneAccess(state))throw new WebError(409,'feature_already_available');
    if(hasSceneFeatureGift(quote.feature_key,credits))throw new WebError(409,'free_feature_available');
    if(quote.feature_key==='video_unlock'||quote.feature_key==='video_pass'){
     const ctx=await this.videos.context({...current,media_signature:quote.media_signature??'',panel_id:quote.panel_id??0,media_id:quote.requested_photo_uuid??quote.media_id??''},tx);
     if(credits&&hasVideoGift(quote.feature_key,credits))throw new WebError(409,'free_feature_available');
     if(!ctx.scene_active)throw new WebError(409,'stale_scene');
     if(hasVideoAccess(ctx))throw new WebError(409,'video_already_available');
     if(quote.video_id&&(!ctx.video||ctx.video.video_id!==quote.video_id))throw new WebError(409,'stale_video_offer');
     if(quote.feature_key==='video_pass'){
      const offer=await new VideoCommerceRepository(tx as unknown as typeof sql).passOfferContext(current.chat_id,current.scene_session_id,'web');
      if(offer.user_id!==userId || offer.scene_session_id!==quote.scene_session_id || (!quote.video_id&&!offer.available) ||
        hasVideoAccess(offer))throw new WebError(409,'stale_video_offer');
      const prices=resolveVideoPassPlan(offer.paid_scene_unlock_token);
      if(!prices || prices.purchase_variant!==quote.payload?.purchase_variant ||
        prices.paid_scene_unlock_token!==quote.payload?.paid_scene_unlock_token)throw new WebError(409,'stale_video_offer');
      const currency=provider==='credits'?'CRD':'RUB';
      const price=webProductPrice(prices,currency);
      if(price.amount==null || String(price.amount)!==quote.amount || price.originalAmount!==quote.payload?.original_amount ||
        (currency==='RUB' && (prices.amount_xtr!==quote.amount_xtr || prices.discount_percent!==quote.payload?.discount_percent)))
        throw new WebError(409,quote.settlement?'price_changed':'stale_video_offer');
     }
    }
   }
   if(quote.kind==='credit_topup'){
    const mode=quote.payload?.topup_mode as TopupMode|undefined;
    const payment=mode==='custom'?{amount:quote.amount,currency:quote.currency}:undefined;
    const currentQuote=topupQuote(mode==='custom'?undefined:Number(quote.payload?.base_credits),provider,[provider],mode,payment);
    if(currentQuote.currency!==quote.currency || currentQuote.amount!==quote.amount ||
      currentQuote.payload?.bonus_credits!==quote.payload?.bonus_credits || currentQuote.payload?.base_credits!==quote.payload?.base_credits)throw new WebError(409,'price_changed');
   }else if(quote.settlement){
    const query=tx as unknown as typeof sql;
    const plans=await resolveWebProductPlans(new MediaCommerceRepository(query),new VideoCommerceRepository(query),quote.chat_id);
    const currentPlan=plans.find(plan=>plan.sku===quote.sku);
    if(!currentPlan)throw new WebError(409,'stale_offer');
    const upgrade=quote.payload?.subscription_change==='upgrade'
      ? eligibleWebUpgrade(currentPlan,await getEntitlements(tx,userId)) : null;
    const currency=provider==='credits'?'CRD':'RUB';
    const price=webProductPrice(currentPlan,currency,upgrade);
    if(currency!==quote.currency || price.amount==null || compareDecimals(String(price.amount),quote.amount)!==0 ||
       price.promoKey!==quote.payload?.promo_key || currentPlan.subscription_days!==quote.subscription_days ||
       (currentPlan.grant_cycle??null)!==(quote.payload?.grant_cycle??null))
      throw new WebError(409,'price_changed');
   }
   if(quote.kind==='photo'&&quote.media_id&&await isUnlocked(tx,userId,quote.media_id))throw new WebError(409,'media_already_unlocked');
   if(provider==='credits' && quote.kind==='photo' && current){
    const state=await loadSceneAccessStatus(tx as unknown as typeof sql,{chat_id:current.chat_id,scene_session_id:current.scene_session_id});
    if(state && hasSceneAccess(state))throw new WebError(409,'media_already_available');
    const gifts=await loadFreeCredits(tx as unknown as typeof sql,current.chat_id);
    if((gifts?.free_photo_unlocks??0)>0)throw new WebError(409,'free_feature_available');
   }
   const amount=invoiceAmount(quote);
   const id=randomUUID(),token='web_inv_'+randomUUID();
   const action=quote.kind==='credit_topup'?'credit_topup_payment':quote.kind==='subscription'?'subscription_payment':quote.kind==='photo'?'photo_payment':'feature_payment';
   const payload={...(quote.payload??{}),source:'web',user_id:userId,purchase_id:id,web_client_ids:[clientId],idempotency_key:id,chat_id:quote.chat_id,scene_session_id:quote.scene_session_id,turn_no:quote.turn_no,scene_turn_no:quote.scene_turn_no,character_i:quote.character_i,scene_mode:quote.scene_mode,subscription_days:quote.subscription_days??null,subscription_sku:quote.kind==='subscription'?quote.sku:null,feature_key:quote.feature_key??null,media_signature:quote.media_signature??null,target_message_id:quote.panel_id??null,photo_message_id:quote.panel_id??null,photo_uuid:quote.media_id??null,requested_photo_uuid:quote.requested_photo_uuid??null,source_photo_uuid:quote.source_photo_uuid??null,video_media_signature:quote.video_media_signature??null,video_id:quote.video_id??null,photo_sku:quote.kind==='photo'?quote.sku:null};
   if(quote.chat_id==null){
    if(quote.kind!=='subscription'&&quote.kind!=='credit_topup')throw new WebError(400,'chat_required');
    await r(tx,"INSERT INTO public.interaction_tokens(token,kind,chat_id,payload_json,action_kind,sku,payment_source,amount,currency,amount_xtr,invoice_title,invoice_description,invoice_label,invoice_button_text) VALUES($1,'invoice_payload',NULL,$2::text::jsonb,$10,$3,$4,$5::integer,$6,$7::integer,$8,$9,$8,$8)",[token,JSON.stringify(payload),quote.sku,provider,amount,quote.currency.toUpperCase(),quote.amount_xtr,quote.title,quote.description,action]);
   }else await r(tx,"SELECT * FROM public.media_upsert_invoice_token($1,'invoice_payload',$2,$3,$4,$5::smallint,$6::text::jsonb,$7,$8,$9,$10::integer,$11,$12::integer,NULL,NULL,NULL,NULL,$13,$14,$13,$13)",[token,quote.chat_id,quote.scene_session_id,quote.turn_no,quote.scene_turn_no,JSON.stringify(payload),action,quote.sku,provider,amount,quote.currency.toUpperCase(),quote.amount_xtr,quote.title,quote.description]);
   const row=(await r(tx,"INSERT INTO app_private.web_purchases(purchase_id,user_id,chat_id,client_id,fingerprint,provider,payment_token,quote) VALUES($1::uuid,$2,$3,$4,$5,$6,$7,$8::text::jsonb) RETURNING *",[id,userId,quote.chat_id,clientId,fingerprint,provider,token,JSON.stringify({...quote,amount:normalizeDecimal(quote.amount),currency:quote.currency.toUpperCase()})]))[0]!;
   if(provider==='credits'){
    const [settled]=await r(tx,'SELECT balance::text,held,debited FROM app_private.credit_debit($1::uuid)',[id]);
    if(settled?.held)throw new WebError(409,'credit_hold');
    if(!settled?.debited){
     const current=Number(settled?.balance);
     if(Number.isSafeInteger(current) && current>=0 && current<Number(amount))throw new InsufficientCreditsError(Number(amount),current);
     throw new WebError(409,'payment_confirmation_conflict');
    }
    const [paid]=await r(tx,'SELECT * FROM app_private.web_purchases WHERE purchase_id=$1::uuid',[id]);
    return {purchase:asPurchase(paid!),created:true};
   }
   return {purchase:asPurchase(row),created:true};
  });
 }

 async claimCreation(id:string):Promise<boolean>{
  return this.query.begin(async tx=>{
   await this.lockPurchaseChat(tx,id);
   await r(tx,"UPDATE app_private.web_purchases SET status='creation_uncertain',error_code='creation_lease_expired',updated_at=clock_timestamp() WHERE purchase_id=$1::uuid AND status='creating' AND creation_started_at<clock_timestamp()-interval '2 minutes'",[id]);
   const [candidate]=await r(tx,"SELECT user_id,quote,payment_token FROM app_private.web_purchases WHERE purchase_id=$1::uuid AND status='created'",[id]);
   if(!candidate)return false;
   if(candidate.quote.kind==='subscription' && await this.holdBaseDuringFull(tx,candidate)){
    await r(tx,"UPDATE app_private.web_purchases SET status='failed',error_code='base_unavailable_during_full',updated_at=clock_timestamp() WHERE purchase_id=$1::uuid",[id]);
    return false;
   }
   return (await r(tx,"UPDATE app_private.web_purchases SET status='creating',creation_started_at=clock_timestamp(),updated_at=clock_timestamp() WHERE purchase_id=$1::uuid AND status='created' RETURNING purchase_id",[id])).length===1;
  });
 }
 async bindCheckout(id:string,checkout:ProviderCheckout):Promise<void>{
  await this.query.begin(async tx=>{
   await this.lockPurchaseChat(tx,id);
   const p=(await r(tx,"SELECT * FROM app_private.web_purchases WHERE purchase_id=$1::uuid FOR UPDATE",[id]))[0];if(!p)throw new WebError(404,'purchase_not_found');
   if(checkout.provider_request_id)await r(tx,"UPDATE app_private.web_purchases SET quote=jsonb_set(quote,'{provider_request_id}',to_jsonb($2::text)) WHERE purchase_id=$1::uuid",[id,checkout.provider_request_id]);
   const existing=checkout.external_kind==='invoice'?p.external_invoice_id:p.external_payment_id;
   if(existing&&existing!==checkout.external_id)throw new WebError(409,'provider_binding_conflict');
   await r(tx,"UPDATE app_private.web_purchases SET external_kind=$2,external_invoice_id=CASE WHEN $2='invoice' THEN $3 ELSE external_invoice_id END,external_payment_id=CASE WHEN $2='payment' THEN $3 ELSE external_payment_id END,checkout_url=$4,expires_at=$5::timestamptz,status=CASE WHEN status IN ('created','creating','creation_uncertain') THEN 'pending' ELSE status END,error_code=CASE WHEN status IN ('created','creating','creation_uncertain') THEN NULL ELSE error_code END,updated_at=clock_timestamp() WHERE purchase_id=$1::uuid",[id,checkout.external_kind,checkout.external_id,checkout.checkout_url,checkout.expires_at]);
   await r(tx,"UPDATE public.interaction_tokens SET checkout_url=$2,external_payment_id=CASE WHEN $3='payment' THEN $4 ELSE external_payment_id END,expires_at=$5::timestamptz WHERE token=$1",[p.payment_token,checkout.checkout_url,checkout.external_kind,checkout.external_id,checkout.expires_at]);
  });
 }
 async markCreationFailure(id:string,ambiguous:boolean,code:string):Promise<void>{await this.query.begin(async tx=>{await this.lockPurchaseChat(tx,id);await r(tx,"UPDATE app_private.web_purchases SET status=$2,error_code=$3,updated_at=clock_timestamp() WHERE purchase_id=$1::uuid AND status='creating'",[id,ambiguous?'creation_uncertain':'failed',code]);});}

 private async retainLegacyNowPaymentsAttempt(tx:DB,p:WebPurchase):Promise<void>{
  if(!p.external_payment_id||!p.external_invoice_id)return;
  // During rollout the old Gateway may still write a provisional ID after backfill.
  const proof=p.provider_data;
  const bound=proof?.provider===p.provider && proof.order_id===p.purchase_id &&
    proof.external_invoice_id===p.external_invoice_id && proof.external_payment_id===p.external_payment_id &&
    proof.price_currency?.toUpperCase()===p.quote.currency.toUpperCase() &&
    /^[0-9]+(?:[.][0-9]+)?$/.test(proof.price_amount) && compareDecimals(proof.price_amount,p.quote.amount)===0;
  const observedStatus=proof?.status;
  const observed=bound&&observedStatus!==undefined&&observedStatus!=='review'&&(observedStatus!=='paid'||
    (proof.pay_currency&&receivedFullAmount(proof,true)));
  const status=observed?observedStatus:'pending';
  const evidence=observed?attemptEvidence(undefined,proof,status):{};
  await r(tx,`INSERT INTO app_private.web_payment_attempts
   (purchase_id,provider,external_invoice_id,external_payment_id,status,provider_data,invoice_verified_at,created_at,updated_at)
   VALUES($1::uuid,'nowpayments',$2,$3,$4,$5::text::jsonb,CASE WHEN $6 THEN $7::timestamptz END,$8::timestamptz,$7::timestamptz)
   ON CONFLICT(provider,external_payment_id) DO NOTHING`,
   [p.purchase_id,p.external_invoice_id,p.external_payment_id,status,JSON.stringify({legacy_provider_data:proof,...evidence}),
    bound,p.updated_at,p.created_at]);
 }

 async claimNowPaymentsAttemptCheck(id:string):Promise<string|undefined>{
  return this.query.begin(async tx=>{
   const [p]=await r(tx,"SELECT * FROM app_private.web_purchases WHERE purchase_id=$1::uuid FOR UPDATE",[id]);
   if(!p||!isNowPaymentsTopupInvoice(asPurchase(p))||!['pending','failed','expired'].includes(p.status)||p.credit_review)return;
   await this.retainLegacyNowPaymentsAttempt(tx,asPurchase(p));
   // At most one provider request per order per interval, with unchecked
   // attempts first and the oldest previous check next.
   const [attempt]=await r(tx,`UPDATE app_private.web_payment_attempts SET last_checked_at=clock_timestamp()
    WHERE provider='nowpayments' AND external_payment_id=(
     SELECT a.external_payment_id FROM app_private.web_payment_attempts a
     WHERE a.purchase_id=$1::uuid AND a.status<>'refunded'
      AND NOT EXISTS (SELECT 1 FROM app_private.web_payment_attempts recent
       WHERE recent.purchase_id=a.purchase_id AND recent.last_checked_at>clock_timestamp()-interval '30 seconds')
     ORDER BY a.last_checked_at NULLS FIRST,a.created_at,a.external_payment_id LIMIT 1)
    RETURNING external_payment_id`,[id]);
   return attempt?.external_payment_id;
  });
 }

 private async nowPaymentsAttempt(tx:DB,p:WebPurchase,payment:ProviderPayment,creditReview:string|null):Promise<WebPurchase>{
  const id=p.purchase_id,paymentId=payment.external_payment_id,invoiceId=p.external_invoice_id;
  if(!invoiceId)throw new WebError(409,'provider_binding_required');
  const settled=['paid','fulfillment_pending','fulfilled'].includes(p.status);
  if(!settled||p.external_payment_id===paymentId)await this.retainLegacyNowPaymentsAttempt(tx,p);
  const [row]=await r(tx,`SELECT purchase_id,external_invoice_id,invoice_verified_at,status,provider_data
   FROM app_private.web_payment_attempts WHERE provider='nowpayments' AND external_payment_id=$1`,[paymentId]);
  const previous=row as PaymentAttempt|undefined;
  if(previous && (previous.purchase_id!==id || previous.external_invoice_id!==invoiceId))
   throw new WebError(409,'provider_binding_conflict');
  if(payment.external_invoice_id===null ? !previous?.invoice_verified_at : payment.external_invoice_id!==invoiceId)
   throw new WebError(409,'provider_binding_conflict');
  payment=confirmPaymentAmount(payment,true);
  if(payment.status==='review')throw new WebError(409,'provider_payment_proof_required');

  const winner=settled?p.external_payment_id:null;
  if(settled&&!winner)throw new WebError(409,'payment_confirmation_conflict');
  const status=attemptStatus(previous?.status,payment.status);
  const proof=attemptEvidence(previous,payment,status);
  const reviewReason=winner && winner!==paymentId && proof.received
   ?proof.received.status==='paid'?'additional_payment':'additional_partial_payment':null;

  const [saved]=await r(tx,`INSERT INTO app_private.web_payment_attempts AS a
   (purchase_id,provider,external_invoice_id,external_payment_id,status,provider_data,invoice_verified_at,review_reason)
   VALUES($1::uuid,'nowpayments',$2,$3,$4,$5::text::jsonb,clock_timestamp(),$6)
   ON CONFLICT(provider,external_payment_id) DO UPDATE SET status=EXCLUDED.status,provider_data=EXCLUDED.provider_data,
    invoice_verified_at=COALESCE(a.invoice_verified_at,EXCLUDED.invoice_verified_at),
    review_reason=COALESCE(EXCLUDED.review_reason,a.review_reason),updated_at=clock_timestamp()
   WHERE a.purchase_id=EXCLUDED.purchase_id AND a.external_invoice_id=EXCLUDED.external_invoice_id
   RETURNING external_payment_id`,[id,invoiceId,paymentId,status,JSON.stringify(proof),reviewReason]);
  if(!saved)throw new WebError(409,'provider_binding_conflict');

  if(winner){
   if(winner!==paymentId||payment.status!=='refunded'||previous?.status==='refunded')return p;
   await r(tx,`UPDATE app_private.web_purchases SET
    provider_data=jsonb_set(COALESCE(provider_data,'{}'::jsonb),'{last_credit_review}',$2::text::jsonb)
    WHERE purchase_id=$1::uuid`,[id,JSON.stringify(payment)]);
   await r(tx,'SELECT app_private.credit_review_topup($1::uuid,$2,$3)',[id,'full_refund','nowpayments:'+paymentId+':'+payment.raw_status]);
   return asPurchase((await r(tx,'SELECT * FROM app_private.web_purchases WHERE purchase_id=$1::uuid',[id]))[0]!);
  }
  if(status!=='paid'||payment.status!=='paid'||creditReview||requiresPurchaseReview(p.error_code))return p;

  // An unpaid legacy order may still have a provisional ID in both records.
  // Only an active token with that exact binding can adopt the winning payment.
  const [token]=await r(tx,`UPDATE public.interaction_tokens SET external_payment_id=$2,status='paid',paid_at=clock_timestamp()
   WHERE token=$1 AND external_payment_id IS NOT DISTINCT FROM $3 AND status='active' AND paid_at IS NULL
    AND kind='invoice_payload' AND action_kind='credit_topup_payment' AND chat_id IS NULL AND payment_source='nowpayments'
    AND payload_json->>'user_id'=$4 AND payload_json->>'purchase_id'=$5 AND sku=$6 AND amount=$7::integer AND currency=$8
   RETURNING token`,[p.payment_token,paymentId,p.external_payment_id,p.user_id,id,p.quote.sku,invoiceAmount(p.quote),p.quote.currency]);
  if(!token)throw new WebError(409,'payment_confirmation_conflict');
  const [paid]=await r(tx,`UPDATE app_private.web_purchases SET external_payment_id=$2,status='paid',error_code=NULL,
   provider_data=$3::text::jsonb,updated_at=clock_timestamp()
   WHERE purchase_id=$1::uuid AND external_payment_id IS NOT DISTINCT FROM $4
    AND status IN ('pending','failed','expired') AND credit_review IS NULL RETURNING *`,
   [id,paymentId,JSON.stringify(payment),p.external_payment_id]);
  if(!paid)throw new WebError(409,'payment_confirmation_conflict');
  await r(tx,`UPDATE app_private.web_payment_attempts SET review_reason=CASE
    WHEN provider_data#>>'{received,status}'='paid' THEN 'additional_payment' ELSE 'additional_partial_payment' END,
    updated_at=clock_timestamp()
   WHERE purchase_id=$1::uuid AND provider='nowpayments' AND external_payment_id<>$2 AND provider_data ? 'received'`,[id,paymentId]);
  return asPurchase(paid);
 }

 async confirmVerified(id:string,payment:ProviderPayment):Promise<WebPurchase>{
  return this.query.begin(async tx=>{
   await this.lockPurchaseChat(tx,id);
   const p=(await r(tx,"SELECT * FROM app_private.web_purchases WHERE purchase_id=$1::uuid FOR UPDATE",[id]))[0];if(!p)throw new WebError(404,'purchase_not_found');
   const quote=p.quote as WebCommerceQuote;
   if(p.provider==='credits'||p.provider==='paymentwings')throw new WebError(409,'provider_payment_proof_required');
   if(quote.kind==='credit_topup' && !p.external_payment_id && !p.external_invoice_id)throw new WebError(409,'provider_binding_required');
   if(payment.provider!==p.provider||payment.order_id!==id||payment.price_currency.toUpperCase()!==quote.currency.toUpperCase()||compareDecimals(payment.price_amount,quote.amount)!==0)throw new WebError(409,'provider_order_mismatch');
   if(!payment.external_payment_id||(payment.attempt_id&&payment.attempt_id!==p.payment_token))
    throw new WebError(409,'provider_binding_conflict');
   if(p.provider==='nowpayments'){
    // The attempt journal and legacy purchases share a provider-wide payment identity.
    await r(tx,"SELECT pg_advisory_xact_lock(hashtextextended('nowpayments-payment:'||$1,0))",[payment.external_payment_id]);
    const [conflict]=await r(tx,`SELECT 1 FROM app_private.web_payment_attempts
     WHERE provider='nowpayments' AND external_payment_id=$1 AND purchase_id<>$2::uuid
     UNION ALL SELECT 1 FROM app_private.web_purchases
     WHERE provider='nowpayments' AND external_payment_id=$1 AND purchase_id<>$2::uuid LIMIT 1`,[payment.external_payment_id,id]);
    if(conflict)throw new WebError(409,'provider_binding_conflict');
    const purchase=asPurchase(p);
    if(isNowPaymentsTopupInvoice(purchase))return this.nowPaymentsAttempt(tx,purchase,payment,p.credit_review);
   }
   if((p.external_payment_id&&p.external_payment_id!==payment.external_payment_id)||
     (p.external_invoice_id&&p.external_invoice_id!==payment.external_invoice_id))throw new WebError(409,'provider_binding_conflict');
   if(quote.kind==='credit_topup' && (payment.status==='refunded'||payment.status==='review')){
    const kind=payment.status==='refunded'?'full_refund':payment.raw_status==='PARTIALLY_REFUNDED'?'partial_refund':'dispute';
    await r(tx,`UPDATE app_private.web_purchases SET external_payment_id=COALESCE(external_payment_id,$2),
     provider_data=jsonb_set(COALESCE(provider_data,'{}'::jsonb),'{last_credit_review}',$3::text::jsonb)
     WHERE purchase_id=$1::uuid`,[id,payment.external_payment_id,JSON.stringify(payment)]);
    await r(tx,'SELECT app_private.credit_review_topup($1::uuid,$2,$3)',[id,kind,payment.provider+':'+payment.external_payment_id+':'+(payment.refund_event?payment.refund_event.id+':'+payment.refund_event.status+':'+payment.raw_status:payment.raw_status)]);
    return asPurchase((await r(tx,'SELECT * FROM app_private.web_purchases WHERE purchase_id=$1::uuid',[id]))[0]!);
   }
   if(quote.kind==='credit_topup' && p.credit_review)return asPurchase(p);
   payment=confirmPaymentAmount(payment,p.provider==='nowpayments'&&quote.kind==='credit_topup');
   await r(tx,"UPDATE app_private.web_purchases SET external_payment_id=$2,external_invoice_id=COALESCE(external_invoice_id,$3),external_kind=COALESCE(external_kind,CASE WHEN $3::text IS NULL THEN 'payment' ELSE 'invoice' END),provider_data=CASE WHEN $5 AND $6<>'paid' THEN provider_data ELSE $4::text::jsonb END,updated_at=clock_timestamp() WHERE purchase_id=$1::uuid",[id,payment.external_payment_id,payment.external_invoice_id,JSON.stringify(payment),p.provider_data?.status==='paid' && (requiresPurchaseReview(p.error_code)||payment.status!=='refunded'),payment.status]);
   await r(tx,"UPDATE public.interaction_tokens SET external_payment_id=$2 WHERE token=$1 AND (external_payment_id IS NULL OR external_payment_id=$2)",[p.payment_token,payment.external_payment_id]);
   if(payment.status==='paid'){
    const action=quote.kind==='credit_topup'?'credit_topup_payment':quote.kind==='subscription'?'subscription_payment':quote.kind==='photo'?'photo_payment':'feature_payment';
    if(p.chat_id==null){
     if(quote.kind!=='subscription'&&quote.kind!=='credit_topup')throw new WebError(409,'invalid_subscription_snapshot');
     await r(tx,"UPDATE public.interaction_tokens SET status=CASE WHEN status='fulfilled' THEN status ELSE 'paid' END,paid_at=COALESCE(paid_at,clock_timestamp()) WHERE token=$1 AND kind='invoice_payload' AND action_kind=$7 AND payload_json->>'user_id'=$2 AND payload_json->>'purchase_id'=$3 AND payment_source=$4 AND amount=$5::integer AND currency=$6",[p.payment_token,p.user_id,id,p.provider,invoiceAmount(quote),quote.currency,action]);
    }else await r(tx,"SELECT * FROM public.media_mark_invoice_paid($1,$2,'invoice_payload',$3,$4,NULL,NULL,$5,$6,$7::integer,NULL)",[p.payment_token,p.chat_id,action,p.provider,payment.external_payment_id,quote.currency,quote.amount]);
    const token=(await r(tx,"SELECT status FROM public.interaction_tokens WHERE token=$1",[p.payment_token]))[0];
    if(!token||!['paid','fulfilled'].includes(token.status))throw new WebError(409,'payment_confirmation_conflict');
    // A late payment for a formerly failed legacy order can arrive after the same right was bought with credits.
    if(p.status!=='fulfilled' && !requiresPurchaseReview(p.error_code) && token.status==='paid' && quote.kind!=='credit_topup'){
     const [overlap]=await r(tx,`SELECT 1 FROM app_private.web_purchases other WHERE app_private.payment_owner_at(other.user_id,other.created_at)=app_private.payment_owner_at($1::varchar,other.created_at)
      AND other.provider='credits' AND other.purchase_id<>$2::uuid AND other.quote->>'sku'=$3
      AND other.status IN ('paid','fulfillment_pending','fulfilled') AND other.created_at >= $4::timestamptz
      AND (other.quote->>'scene_session_id' IS NOT DISTINCT FROM $5 OR other.quote->>'kind'='subscription')
      AND other.quote->>'media_id' IS NOT DISTINCT FROM $6 AND other.quote->>'video_id' IS NOT DISTINCT FROM $7 LIMIT 1`,
      [p.user_id,id,quote.sku,p.created_at,quote.scene_session_id,quote.media_id??null,quote.video_id??null]);
     if(overlap)return asPurchase((await r(tx,"UPDATE app_private.web_purchases SET status='fulfillment_pending',error_code='duplicate_payment_requires_review',updated_at=clock_timestamp() WHERE purchase_id=$1::uuid RETURNING *",[id]))[0]!);
    }
    if(p.status!=='fulfilled' && !requiresPurchaseReview(p.error_code) && token.status==='paid' && quote.kind==='subscription'
      && await this.holdBaseDuringFull(tx,p)){
     await r(tx,"UPDATE app_private.web_purchases SET status='fulfillment_pending',error_code='paid_base_requires_review' WHERE purchase_id=$1::uuid",[id]);
    }else{
     await r(tx,"UPDATE app_private.web_purchases SET status='paid',error_code=NULL WHERE purchase_id=$1::uuid AND status NOT IN ('fulfilled','fulfillment_pending')",[id]);
    }
   }else{
    const status=payment.status==='expired'?'expired':['failed','refunded'].includes(payment.status)?'failed':'pending';
    await r(tx,"UPDATE app_private.web_purchases SET status=CASE WHEN status IN ('paid','fulfillment_pending','fulfilled') OR (status IN ('expired','failed') AND $2='pending') THEN status ELSE $2 END,error_code=CASE WHEN $3='refunded' AND NOT $4 THEN 'provider_refunded' ELSE error_code END WHERE purchase_id=$1::uuid",[id,status,payment.status,requiresPurchaseReview(p.error_code)]);
   }
   return asPurchase((await r(tx,"SELECT * FROM app_private.web_purchases WHERE purchase_id=$1::uuid",[id]))[0]!);
  });
 }

 async fulfill(id:string):Promise<WebPurchase>{
  return this.query.begin(async tx=>{
   await this.lockPurchaseChat(tx,id);
   const p=(await r(tx,"SELECT * FROM app_private.web_purchases WHERE purchase_id=$1::uuid FOR UPDATE",[id]))[0];if(!p)throw new WebError(404,'purchase_not_found');
   if(requiresPurchaseReview(p.error_code)||!['paid','fulfillment_pending'].includes(p.status))return asPurchase(p);
   const q=p.quote as WebCommerceQuote;
   if(q.kind==='credit_topup'){
    await r(tx,'SELECT app_private.credit_fulfill_topup($1::uuid)',[id]);
    return asPurchase((await r(tx,'SELECT * FROM app_private.web_purchases WHERE purchase_id=$1::uuid',[id]))[0]!);
   }
   
   await r(tx,"SELECT 1 FROM public.chat_state WHERE chat_id=$1 AND user_id=app_private.account_owner($2::varchar) FOR UPDATE",[p.chat_id,p.user_id]);
   await r(tx,"SELECT set_config('app_private.media_source','web',true)");
   if(q.kind==='subscription'){
    if(await this.holdBaseDuringFull(tx,p)){
     const [invoice]=await r(tx,"SELECT status FROM public.interaction_tokens WHERE token=$1",[p.payment_token]);
     const alreadyGranted=invoice?.status==='fulfilled';
     return asPurchase((await r(tx,"UPDATE app_private.web_purchases SET status=$2,error_code=$3,updated_at=clock_timestamp() WHERE purchase_id=$1::uuid RETURNING *",
       [id,alreadyGranted?'fulfilled':'fulfillment_pending',alreadyGranted?null:'paid_base_requires_review']))[0]!);
    }
    if(!q.subscription_days||q.subscription_days<=0)throw new WebError(409,'invalid_subscription_snapshot');
    if(q.payload?.account_subscription===true||p.chat_id==null){await r(tx,'SELECT app_private.web_activate_account_subscription($1::uuid)',[id]);}
    else if(q.payload?.subscription_tier==='full')await r(tx,'SELECT public.media_activate_full_subscription($1,$2,$3,$4::integer,$5)',[p.payment_token,p.chat_id,q.sku,q.subscription_days,q.payload.subscription_change??'renew']);
    else await activateSubscription(tx as unknown as typeof sql,{payment_token:p.payment_token,chat_id:Number(p.chat_id),subscription_sku:q.sku,subscription_days:q.subscription_days});
   }else if(q.kind==='feature'&&(q.feature_key==='video_unlock'||q.feature_key==='video_pass')){
    if(q.feature_key==='video_pass'){
     const [grant]=await r(tx,'SELECT public.media_activate_video_pass($1,$2) AS activated',[p.payment_token,p.chat_id]);
     if(!Number(grant?.activated))return asPurchase((await r(tx,"UPDATE app_private.web_purchases SET status='fulfillment_pending',error_code='paid_scene_requires_review',updated_at=clock_timestamp() WHERE purchase_id=$1::uuid RETURNING *",[id]))[0]!);
    }
    if(q.video_id){
     const prepare=(db:DB)=>this.videos.prepare({request_key:'paid:'+p.payment_token,payment_token:p.payment_token,chat_id:Number(p.chat_id)},db);
     // Keep a paid scene open when preparing the optional video fails. Recovery
     // retries this immutable snapshot and the existing delivery request key.
     const delivery=q.feature_key==='video_pass'
       ? await tx.savepoint(nested=>prepare(nested)).catch(()=>null)
       : await prepare(tx);
     if(!delivery)return asPurchase((await r(tx,"UPDATE app_private.web_purchases SET status='fulfillment_pending',error_code='video_delivery_pending',updated_at=clock_timestamp() WHERE purchase_id=$1::uuid RETURNING *",[id]))[0]!);
     if(delivery.status==='duplicate_payment_requires_review'){
      return asPurchase((await r(tx,"UPDATE app_private.web_purchases SET status='fulfillment_pending',error_code='duplicate_payment_requires_review',updated_at=clock_timestamp() WHERE purchase_id=$1::uuid RETURNING *",[id]))[0]!);
     }
     q.payload={...(q.payload??{}),video_delivery_id:delivery.delivery_id};
     await r(tx,'UPDATE app_private.web_purchases SET quote=$2::text::jsonb WHERE purchase_id=$1::uuid',[id,JSON.stringify(q)]);
    }else if(q.feature_key==='video_unlock')throw new WebError(409,'missing_video_snapshot');
   }else if(q.kind==='feature'&&q.feature_key==='scene_unlock'){
    if(!q.scene_session_id)throw new WebError(409,'missing_scene');
    const grant=await activateSceneAccess(tx as unknown as typeof sql,{payment_token:p.payment_token,chat_id:Number(p.chat_id),scene_session_id:q.scene_session_id,scene_access_sku:q.sku});
    if(!grant)return asPurchase((await r(tx,"UPDATE app_private.web_purchases SET status='fulfillment_pending',error_code='paid_scene_requires_review',updated_at=clock_timestamp() WHERE purchase_id=$1::uuid RETURNING *",[id]))[0]!);
   }else if(q.kind==='photo'){
    if(!q.media_id||!q.media_signature||!q.panel_id)throw new WebError(409,'missing_media_snapshot');
    await new MediaEventRepository(tx as unknown as typeof sql).storePhotoEvent({chat_id:Number(p.chat_id),scene_session_id:q.scene_session_id,turn_no:q.turn_no,scene_turn_no:q.scene_turn_no,event_type:'media.photo.unlocked.paid',media_signature:q.media_signature,uuid:q.media_id,panel_message_id:q.panel_id,price_xtr:q.amount_xtr??0,access_mode:'paid',action_kind:'photo_request',fulfillment_invoice_token:p.payment_token,next_invoice_token:null,next_invoice_link:null,price_required:0});
   }else if(q.kind==='feature'&&q.feature_key==='fast_scene_skip'){
    const eventId=p.purchase_id;
    const data={client_message_id:'commerce:'+id,entry_mode:'fast_scene_skip',payment_token:p.payment_token,feature_key:'fast_scene_skip'};
    const [owner]=await r(tx,'SELECT app_private.account_owner($1::varchar) AS user_id',[p.user_id]);
    const envelope={event_id:eventId,user_id:owner!.user_id,chat_id:Number(p.chat_id),character_i:q.character_i,scene_mode:'fast',source:'web',action:'reset',data};
    await r(tx,"INSERT INTO app_private.web_operations(event_id,user_id,chat_id,client_message_id,action,fingerprint,envelope) VALUES($1::uuid,$2,$3,$4,'reset',$5,$6::text::jsonb) ON CONFLICT(chat_id,client_message_id) DO NOTHING",[eventId,envelope.user_id,p.chat_id,'commerce:'+id,createHash('sha256').update(JSON.stringify(envelope)).digest('hex'),JSON.stringify(envelope)]);
   }else throw new WebError(409,'unsupported_fulfillment');
   const token=(await r(tx,"SELECT status FROM public.interaction_tokens WHERE token=$1",[p.payment_token]))[0];
   const status=token?.status==='fulfilled'?'fulfilled':'fulfillment_pending';
   return asPurchase((await r(tx,"UPDATE app_private.web_purchases SET status=$2,error_code=CASE WHEN error_code='video_delivery_pending' THEN NULL ELSE error_code END,updated_at=clock_timestamp() WHERE purchase_id=$1::uuid RETURNING *",[id,status]))[0]!);
  });
 }
}
