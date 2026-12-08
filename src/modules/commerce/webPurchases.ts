import {createHash} from 'node:crypto';
import {config} from '../../config.js';
import {WebError,type WebIdentity} from '../../web/types.js';
import {verifiedMethods} from '../accounts/verifiedIdentity.js';
import {creditTopupSku,topupQuote,topupProviders,type Money,type TopupMode} from '../products/creditPricing.js';
import {compareDecimals,normalizeDecimal} from '../../payments/providers.js';
import type {WebCommerceRepository} from './webPurchaseRepository.js';
import type {WebProductPlan,WebPurchase,WebCommerceQuote} from '../../web/commerceTypes.js';
import {PaymentProviderRegistry,ProviderError,type PaymentProvider,type ProviderCreateInput,type ProviderPayment} from '../../payments/providers.js';
import {webProductPrice} from '../products/webProductPlans.js';
import {hasVideoAccess} from '../access/actionEligibility.js';
import {baseConflictsWithFull,eligibleWebUpgrade} from '../access/webUpgradeEligibility.js';
import type {PublicPurchase} from '../../web/commercePresentation.js';
export const purchaseReviewReasons=['duplicate_payment_requires_review','paid_scene_requires_review','paid_base_requires_review','credit_held','credit_reversed','credit_blocked_before_grant','payment_proof_required'];
export function requiresPurchaseReview(reason:string|null):boolean {
 return reason!=null && purchaseReviewReasons.includes(reason);
}

export type PurchaseInput = {client_message_id:string;chat_code?:string;sku:string;provider?:string;media_id?:string;video_id?:string;subscription_change?:'upgrade'|'renew';settlement?:'credits'|'external';topup_credits?:number;topup_mode?:TopupMode;topup_payment?:Money;expected_price?:Money;expected_bonus_credits?:number;expected_scene_session_id?:string;expected_variant?:string};

export async function buildWebQuote(repository:WebCommerceRepository,plans:(userId:string,chatId:number|null)=>Promise<WebProductPlan[]>,userId:string,input:{chat_code?:string;sku:string;media_id?:string;video_id?:string;subscription_change?:'upgrade'|'renew';settlement?:'credits'|'external'}):Promise<WebCommerceQuote>{
  const context=input.chat_code?await repository.getContext(userId,input.chat_code):{chat_id:null,chat_code:null,character_i:null,scene_session_id:null,turn_no:0,scene_turn_no:null,scene_mode:null};
  if (!input.chat_code && config.MEDIA_ACTION_PLANS_JSON.some(item=>item.sku===input.sku && item.feature_key==='video_pass')) throw new WebError(400,'chat_required');
  const plan=(await plans(userId,context.chat_id)).find(x=>x.sku===input.sku);
  if(!plan)throw new WebError(404,'product_not_found');
  if(plan.kind!=='subscription'&&!input.chat_code)throw new WebError(400,'chat_required');
  if(plan.kind==='feature'&&!['scene_unlock','fast_scene_skip','video_unlock','video_pass'].includes(plan.feature_key??''))throw new WebError(409,'unsupported_feature');
  const videoFeature=plan.feature_key==='video_unlock'||plan.feature_key==='video_pass';
  if(input.video_id&&(!videoFeature||!input.media_id))throw new WebError(400,'unexpected_video_id');
  if((videoFeature||plan.subscription_tier==='full')&&!config.MEDIA_VIDEO_ENABLED)throw new WebError(409,'video_disabled');
  const currency=input.settlement==='credits'?'CRD':'RUB';
  const price=webProductPrice(plan,currency);
  if(price.amount==null&&plan.kind==='subscription')throw new WebError(409,'web_price_unavailable');
  const quote:WebCommerceQuote={...context,sku:plan.sku,kind:plan.kind,title:plan.title,description:plan.description,
    amount:String(price.amount??0),currency,...(input.settlement?{settlement:input.settlement}:{}),
    amount_xtr:plan.amount_xtr,subscription_days:plan.subscription_days,
    feature_key:plan.feature_key,payload:{promo_key:price.promoKey,
      ...(currency==='RUB'?{original_amount_rub:price.originalAmount}:{original_amount_crd:price.originalAmount}),
      web_price_available:price.amount!=null}};
  if(plan.feature_key==='video_pass'||plan.feature_key==='scene_unlock') quote.payload={...quote.payload,duration_days:config.SCENE_ACCESS_DAYS,grant_cycle:plan.grant_cycle??null};
  if(plan.kind==='subscription'){
   quote.payload={...quote.payload,account_subscription:true,subscription_tier:plan.subscription_tier??'base',subscription_change:input.subscription_change??'renew'};
   const rights=await repository.getEntitlements(userId);
   if(baseConflictsWithFull(plan.subscription_tier,rights.full_active))throw new WebError(409,'base_unavailable_during_full');
   if(input.subscription_change==='upgrade'){
    const upgrade=eligibleWebUpgrade(plan,rights);
    if(!upgrade)throw new WebError(409,'upgrade_unavailable');
    const upgradePrice=webProductPrice(plan,currency,upgrade);
    if(upgradePrice.amount==null||upgradePrice.amount<=0)throw new WebError(409,'upgrade_price_unavailable');
    quote.amount=String(upgradePrice.amount);quote.amount_xtr=upgrade.amount_xtr;
    quote.payload={...quote.payload,base_sku:upgrade.base_sku,upgrade_base_sku:upgrade.base_sku,
      ...(currency==='CRD'?{upgrade_discount_percent:config.mediaUpgradeCreditDiscountPercent,
        original_amount_crd:upgradePrice.originalAmount}:{upgrade_discount_percent:config.MEDIA_UPGRADE_DISCOUNT_PERCENT,
        full_discount_percent:config.MEDIA_FULL_DISCOUNT_PERCENT})};
   }
  }else if(input.subscription_change)throw new WebError(400,'unexpected_subscription_change');
  if(plan.kind!=='subscription'&&!context.scene_session_id)throw new WebError(409,'scene_required');
  if(plan.kind==='photo'){
   if(!input.media_id)throw new WebError(400,'media_id_required');
   const offer=await repository.getOffer(userId,input.chat_code!,input.media_id);
   if(!offer||offer.sku!==plan.sku||offer.scene_session_id!==context.scene_session_id)throw new WebError(404,'media_offer_not_found');
   Object.assign(quote,{media_id:offer.media_id,media_signature:offer.media_signature,panel_id:offer.panel_id,turn_no:offer.turn_no,scene_turn_no:offer.scene_turn_no});
  } else if(videoFeature){
   if (plan.feature_key==='video_pass') {
    quote.payload={...quote.payload,user_id:userId,purchase_variant:plan.purchase_variant,paid_scene_unlock_token:plan.paid_scene_unlock_token ?? null,
      original_amount:price.originalAmount,discount_percent:currency==='RUB'?(plan.discount_percent??0):0,
      final_amount:price.amount,currency,pass_only:!input.media_id};
   }
   if(plan.feature_key==='video_unlock'&&!input.media_id)throw new WebError(400,'media_id_required');
   if(input.media_id){
    const offer=await repository.getOffer(userId,input.chat_code!,input.media_id);
    if(!offer)throw new WebError(404,'media_offer_not_found');
    const access=await repository.videos.context(offer);
    if(!access.video||!access.scene_active)throw new WebError(409,'video_unavailable');
    if(input.video_id&&input.video_id!==access.video.video_id)throw new WebError(409,'stale_video_offer');
    if(hasVideoAccess(access))throw new WebError(409,'video_already_available');
    Object.assign(quote,{video_id:access.video.video_id,media_id:offer.media_id,requested_photo_uuid:access.video.requested_photo_uuid,
     source_photo_uuid:access.video.source_photo_uuid,video_media_signature:access.video.media_signature,media_signature:offer.media_signature,panel_id:offer.panel_id,turn_no:offer.turn_no,scene_turn_no:offer.scene_turn_no});
   }
  } else if(input.media_id) throw new WebError(400,'unexpected_media_id');
  return quote;
 }

export function purchaseFingerprint(input:PurchaseInput,quote?:WebCommerceQuote){return createHash('sha256').update(JSON.stringify({chat_code:input.chat_code,sku:input.sku,provider:input.provider,media_id:input.media_id??null,
  ...(!quote&&input.video_id?{video_id:input.video_id}:{}),
  ...(quote?.payload?.purchase_variant ? {purchase_variant:quote.payload.purchase_variant,scene_session_id:quote.scene_session_id} : {}),
  ...(quote?.payload?.grant_cycle ? {grant_cycle:quote.payload.grant_cycle,scene_session_id:quote.scene_session_id} : {}),
  ...(input.settlement?{settlement:input.settlement,topup_credits:input.topup_credits??null,
    expected_price:input.expected_price?{currency:input.expected_price.currency,amount:normalizeDecimal(input.expected_price.amount)}:null,
    expected_bonus_credits:input.expected_bonus_credits??null,expected_variant:input.expected_variant??null,
    expected_scene_session_id:input.expected_scene_session_id??null}:{}),
  ...(input.topup_mode?{topup_mode:input.topup_mode}:{}),
  ...(input.topup_payment?{topup_payment:{amount:normalizeDecimal(input.topup_payment.amount),currency:input.topup_payment.currency}}:{}),
  ...(input.subscription_change==='upgrade'?{subscription_change:'upgrade'}:{})})).digest('hex');}

export function providerInput(p:WebPurchase):ProviderCreateInput{return {order_id:p.purchase_id,attempt_id:p.payment_token,amount:p.quote.amount,currency:p.quote.currency,description:p.quote.description,...(p.quote.kind==='credit_topup'?{purpose:'credit_topup' as const,environment:p.quote.environment,
  ...(p.provider==='paymentwings'?{fee_policy:p.quote.payload?.fee_policy as ProviderCreateInput['fee_policy']}:{})}:{}),...(p.chat_id==null?{user_id:p.user_id}:{chat_id:p.chat_id})};}

function verifyProviderScope(p:WebPurchase,provider:PaymentProvider){
  if(p.quote.kind==='credit_topup' && p.provider!=='paymentwings' &&
     (!provider.settlementScope || p.quote.payload?.provider_scope!==provider.settlementScope))
    throw new ProviderError('provider_environment_mismatch','ambiguous',409);
}
export async function createCheckout(repository:WebCommerceRepository,providers:PaymentProviderRegistry,p:WebPurchase):Promise<void>{
  if(p.provider==='credits')return;
  if(!await repository.claimCreation(p.purchase_id))return;
  try{const provider=providers.get(p.provider,'web');verifyProviderScope(p,provider);const checkout=await provider.create(providerInput(p));await repository.bindCheckout(p.purchase_id,checkout);}
  catch(error){await repository.markCreationFailure(p.purchase_id,!(error instanceof ProviderError)||error.outcome==='ambiguous',error instanceof ProviderError?error.code:'provider_creation_uncertain');}
 }

export async function recover(repository:WebCommerceRepository,p:WebPurchase):Promise<WebPurchase>{
  if(requiresPurchaseReview(p.error_code))return p;
  if(p.status==='paid'||p.status==='fulfillment_pending')return repository.fulfill(p.purchase_id);
  return p;
 }

export async function recoverPending(repository:WebCommerceRepository):Promise<void>{
  for(const p of await repository.pendingFulfillments()){
   try{await recover(repository,p);}catch{/* Paid state remains durable; the next pass retries the same token. */}
  }
 }

export async function notification(repository:WebCommerceRepository,providers:PaymentProviderRegistry,providerId:string,raw:string,signature:string|undefined){
  const provider=providers.get(providerId,'web');
  if(provider.observeNotification){
    const observation=provider.observeNotification(raw);
    const observed=await repository.recordProviderObservation(providerId,observation.external_id,observation.environment);
    return {accepted:true,purchase_id:observed.purchase_id,status:observed.status};
  }
  if(!provider.verifyNotification)throw new WebError(404,'notification_not_supported');
  const payment:ProviderPayment=provider.verifyNotification(raw,signature);
  let p:WebPurchase|null=null;
  if(payment.order_id){try{p=await repository.getById(payment.order_id);}catch{throw new WebError(404,'purchase_not_found');}}
  if(!p)p=await repository.getByProviderExternal(providerId,payment.external_payment_id);
  if(!p)throw new WebError(404,'purchase_not_found');
  // The repository revalidates immutable order, provider, IDs, currency and amount under lock.
  verifyProviderScope(p,provider);
  const bound=payment.provider==='sbp' && payment.order_id===null && p.provider==='sbp' && p.external_payment_id===payment.external_payment_id;
  p=await repository.confirmVerified(p.purchase_id,bound?{...payment,order_id:p.purchase_id}:payment);
  p=await recover(repository,p);
  return {accepted:true,purchase_id:p.purchase_id,status:p.status};
 }

export async function purchase(repository:WebCommerceRepository,providers:PaymentProviderRegistry,consent:(userId:string)=>Promise<void>,plans:(userId:string,chatId:number|null)=>Promise<WebProductPlan[]>,publicPurchase:(p:WebPurchase)=>PublicPurchase,userId:string,input:PurchaseInput,identityProof?:WebIdentity){
  await consent(userId);
  const old=await repository.findByClient(userId,input.client_message_id);
  if(old){
   const confirmedVideo = input.video_id != null || (old.provider==='credits' && old.quote.video_id != null);
   if(old.fingerprint!==purchaseFingerprint(input,old.quote) || (confirmedVideo && input.video_id!==old.quote.video_id))
    throw new WebError(409,'idempotency_conflict');
   if(old.status==='created')await createCheckout(repository,providers,old);
   return publicPurchase(await recover(repository,await repository.getOwned(userId,old.purchase_id)));
  }
  const identity=purchaseFingerprint(input);
  const receipt=()=>repository.findFreeFeature(userId,input.client_message_id,identity);
  const previous=await receipt();
  if(previous)return previous;
  try{
   const topup=input.sku===creditTopupSku;
   if(!config.webCredits.enabled && (input.settlement || topup || input.topup_credits!==undefined || input.expected_price))
     throw new WebError(409,'credit_feature_disabled');
   if(topup && (input.chat_code || input.media_id || input.video_id || input.subscription_change || input.settlement!=='external'))
     throw new WebError(400,'invalid_topup');
   if(!topup && (input.topup_credits!==undefined || input.expected_bonus_credits!==undefined || input.topup_mode || input.topup_payment))throw new WebError(400,'invalid_topup');
   const quote=topup?topupQuote(input.topup_credits,input.provider,topupProviders(providers),input.topup_mode,input.topup_payment):await buildWebQuote(repository,plans,userId,input);
   const fingerprint=purchaseFingerprint(input,quote);
   if(config.webCredits.enabled && (input.settlement || input.expected_scene_session_id || input.expected_variant)){
    if(input.settlement==='credits' && quote.video_id && input.video_id!==quote.video_id)throw new WebError(409,'stale_video_offer');
    if((input.settlement==='credits' && input.provider) || (input.settlement==='external' && !input.provider))throw new WebError(400,'invalid_settlement');
    if(input.settlement==='external' && !topup && quote.kind!=='subscription')throw new WebError(409,'credits_required');
    if(quote.scene_session_id && quote.kind!=='subscription' && input.expected_scene_session_id!==quote.scene_session_id)throw new WebError(409,'stale_scene');
    if((input.expected_variant??null)!==(quote.payload?.purchase_variant??null))throw new WebError(409,'stale_offer');
   }
   if(quote.kind==='photo'&&quote.media_id){const free=await repository.unlockFree(userId,input.chat_code!,quote.media_id,quote);if(free.unlocked)return free;}
   if(quote.kind==='feature'){const free=await repository.redeemFreeFeature(userId,quote,input.client_message_id,identity);if(free.available)return free;}
   if (!identityProof || !verifiedMethods(identityProof).length) throw new WebError(403,'registration_required');
   if(config.webCredits.enabled){
    const internal=input.settlement==='credits';
    if (!input.settlement)throw new WebError(400,'settlement_required');
    if(internal && quote.amount==='0')throw new WebError(409,'web_price_unavailable');
    if(!topup && input.provider==='paymentwings')throw new WebError(400,'payment_method_unavailable');
    if(!input.expected_price || input.expected_price.currency!==quote.currency || compareDecimals(input.expected_price.amount,quote.amount)!==0 ||
       (topup && input.expected_bonus_credits!==quote.payload?.bonus_credits))throw new WebError(409,'price_changed');
    if(internal){
      const result=await repository.createOrGet(userId,input.client_message_id,fingerprint,quote,'credits',identityProof);
      return publicPurchase(await recover(repository,result.purchase));
    }
   }
   if(!input.provider)throw new WebError(402,'payment_required');
   if(quote.amount==='0')throw new WebError(409,'web_price_unavailable');
   if(!providers.list('web').includes(input.provider))throw new WebError(400,'payment_method_unavailable');
   const provider=providers.get(input.provider,'web');
   if(topup && provider.id!=='paymentwings'){
    if(!provider.settlementScope)throw new WebError(409,'provider_environment_unavailable');
    quote.payload={...quote.payload,provider_scope:provider.settlementScope};
   }
   const result=await repository.createOrGet(userId,input.client_message_id,fingerprint,quote,provider.id,identityProof);
   const p=result.purchase;
   await createCheckout(repository,providers,p);
   return publicPurchase(await repository.getOwned(userId,p.purchase_id));
  }catch(error){
   // Another tab may have redeemed this command after the first receipt lookup.
   const concurrent=await receipt();
   if(concurrent)return concurrent;
   throw error;
  }
 }

export const isNowPaymentsTopupInvoice=(p:WebPurchase)=>
  p.provider==='nowpayments'&&p.external_kind==='invoice'&&p.quote.kind==='credit_topup';

export async function status(repository:WebCommerceRepository,providers:PaymentProviderRegistry,publicPurchase:(p:WebPurchase)=>PublicPurchase,userId:string,id:string){
  let p=await repository.getOwned(userId,id);
  if(isNowPaymentsTopupInvoice(p)){
   if(['pending','failed','expired'].includes(p.status) && !requiresPurchaseReview(p.error_code)){
    const provider=providers.get(p.provider,'web');
    if(provider.getStatus)try{
     verifyProviderScope(p,provider);
     const attempt=await repository.claimNowPaymentsAttemptCheck(p.purchase_id);
     if(attempt)p=await repository.confirmVerified(p.purchase_id,await provider.getStatus(attempt,providerInput(p)));
    }catch(error){if(!(error instanceof ProviderError))throw error;}
   }
  }else if(p.status==='pending'&&p.external_payment_id&&p.provider!=='credits'){
   const provider=providers.get(p.provider,'web');
   if(provider.getStatus){try{verifyProviderScope(p,provider);p=await repository.confirmVerified(p.purchase_id,await provider.getStatus(p.external_payment_id,providerInput(p)));}catch(error){if(!(error instanceof ProviderError))throw error;}}
  }
  return publicPurchase(await recover(repository,p));
 }
