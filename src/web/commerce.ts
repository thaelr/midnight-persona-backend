import { MediaCommerceDecisionService } from '../application/mediaCommerceDecision.js';
import {PaymentProviderRegistry} from '../payments/providers.js';
import {recoverPending,notification,purchase,status,type PurchaseInput} from '../modules/commerce/webPurchases.js';
export type {PurchaseInput} from '../modules/commerce/webPurchases.js';
import {webVideoAvailability} from '../modules/access/videoEligibility.js';
import {hasSceneFeatureGift} from '../modules/access/webEntitlements.js';
import {eligibleWebUpgrade} from '../modules/access/webUpgradeEligibility.js';
import {requestVideo} from '../modules/media/webMediaActions.js';
import {publicPurchase} from './commercePresentation.js';
import { WebCommerceRepository } from '../modules/commerce/webPurchaseRepository.js';
import type { WebRepositoryContract } from './types.js';
import { WebError } from './types.js';
import {verifiedMethods} from '../modules/accounts/verifiedIdentity.js';
import type {WebIdentity} from './types.js';
import {creditTopupSku,photoPrice,topupCatalog,topupProviders} from '../modules/products/creditPricing.js';
import {webProductPrice} from '../modules/products/webProductPlans.js';
import { config, maxCommerceAmount } from '../config.js';
import type { WebProductPlan } from './commerceTypes.js';
import type { LocalizationService } from '../localization.js';
import type {WebPhotoPanelAction} from '../modules/media/webPhotoPanels.js';

import {startCommerceRecovery} from '../modules/commerce/recovery.js';

export class WebCommerceService {
 private stopRecovery: (() => Promise<void>) | null = null;
 readonly recoverPending: ()=>ReturnType<typeof recoverPending>;
 readonly notification: (providerId:string,raw:string,signature:string|undefined)=>ReturnType<typeof notification>;
 readonly purchase: (userId:string,input:PurchaseInput,identity?:WebIdentity)=>ReturnType<typeof purchase>;
 readonly status: (userId:string,id:string)=>ReturnType<typeof status>;
 readonly requestVideo: (userId:string,code:string,mediaId:string,clientId:string,expectedVideoId?:string)=>ReturnType<typeof requestVideo>;
 readonly publicPurchase=publicPurchase;
 constructor(readonly repository:WebCommerceRepository, readonly providers:PaymentProviderRegistry, readonly decisions:MediaCommerceDecisionService, readonly accounts:WebRepositoryContract, readonly localization:(Pick<LocalizationService,'getNamespace'|'getTelegramCopy'|'getPaymentMethods'>&Partial<Pick<LocalizationService,'getExactNamespace'>>)|null=null) {
  this.recoverPending=recoverPending.bind(null,repository);
  this.notification=notification.bind(null,repository,providers);
  this.purchase=purchase.bind(null,repository,providers,this.consent.bind(this),this.plans.bind(this),publicPurchase);
  this.status=status.bind(null,repository,providers,publicPurchase);
  this.requestVideo=requestVideo.bind(null,repository,this.consent.bind(this));
 }
 private async visibleProviders(userId:string):Promise<string[]> {
  if(!this.localization)return this.providers.list('web');
  const profile=await this.accounts.getMe(userId);
  const configured=await this.localization.getPaymentMethods(profile.language,'web');
  const available=new Set(this.providers.list('web'));
  return [...new Set([...configured,'nowpayments'])].filter(provider=>available.has(provider));
 }
 private async plans(userId:string,chatId:number|null){
  const plans=await this.decisions.webProductPlans(chatId);
  if(!this.localization)return plans;
  const profile=await this.accounts.getMe(userId);
  // Web catalogue copy is owned by the web namespace. Commerce product copy stays
  // untouched for Telegram and must not override these Web names or descriptions.
  const dictionary=await this.localization.getNamespace(profile.language,'web');
  const productTypes=dictionary.product_types&&typeof dictionary.product_types==='object'&&!Array.isArray(dictionary.product_types)?dictionary.product_types as Record<string,unknown>:{};
  return plans.map(plan=>{
   const variant=plan.purchase_variant==='scene_unlock_upgrade';
   const semantic=variant ? productTypes.scene_unlock_upgrade : productTypes[plan.kind==='subscription'?(plan.subscription_tier??'base'):plan.kind==='photo'?'photo':plan.feature_key??''];
   const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
   const copy=object(semantic);
   const localized=(value:unknown,fallback:string)=>typeof value==='string'&&value.trim()?value.replaceAll('{days}',String(plan.duration_days??plan.subscription_days??'')):fallback;
   // A product with a Web semantic entry owns its description. A missing description
   // is intentional and must not fall back to the older commerce/SKU text.
   const hasSemantic=Object.keys(copy).length>0;
   return {...plan,title:localized(copy.title,plan.title),description:hasSemantic?localized(copy.description,''):plan.description};
  });
 }
 private async consent(userId:string){const p=await this.accounts.getMe(userId);if(!p.age_confirmed_at||!p.terms_accepted_at)throw new WebError(403,'consent_required');}
 async catalog(userId:string,code?:string){
  const context=code?await this.repository.getContext(userId,code):null;
  const chatId=context?.chat_id??null;
  const plans=await this.plans(userId,chatId);
  const rights=await this.repository.getEntitlements(userId);
  const providers=await this.visibleProviders(userId);
  const visiblePlans=plans.filter(p=>p.feature_key!=='fast_scene_skip'||context?.scene_mode==='fast');
  const credits=config.webCredits.enabled;
  const topup=topupCatalog(topupProviders(this.providers),providers);
  const fiatProviders=providers.filter(id=>id!=='paymentwings');
  const products=visiblePlans.map(p=>{
   const upgrade=p.subscription_tier==='full'?eligibleWebUpgrade(p,rights):null;
   const free=p.kind==='photo'&&credits
    ? Boolean(context?.scene_session_id && Number(rights.balances?.free_photo_unlocks)>0)
    : p.free_available??Boolean(context?.scene_session_id&&hasSceneFeatureGift(p.feature_key,rights.balances));
   const action=p.kind!=='subscription'?undefined
    : !rights.subscription_active?'new'
    : p.sku===rights.subscription_sku?'renew'
    : !rights.full_active&&p.subscription_tier==='full'?(upgrade&&(Number(upgrade.amount_rub)>0 || credits&&webProductPrice(p,'CRD',upgrade).amount!=null)?'upgrade':'new')
    : undefined;
   const panel=context!=null && (p.kind==='subscription'?p.show_in_panel!==false && (action==='new'||action==='upgrade')
    : ['scene_unlock','video_unlock','video_pass','fast_scene_skip'].includes(p.feature_key??''));
   const rub=webProductPrice(p,'RUB');
   const credit=webProductPrice(p,'CRD',action==='upgrade'?upgrade:null);
   const external=(!credits||p.kind==='subscription') && rub.amount!=null &&
     (action!=='upgrade'||Number(upgrade?.amount_rub)>0)?fiatProviders:[];
   const creditUpgrade=upgrade?webProductPrice(p,'CRD',upgrade):null;
   return {
    ...(credits?{
      ...(credit.amount==null?{}:{credit_price:credit.amount,credit_original_price:credit.originalAmount,credit_promo_key:credit.promoKey}),
      credit_upgrade:creditUpgrade?.amount!=null&&upgrade
        ?{subscription_change:'upgrade',base_sku:upgrade.base_sku,price:{amount:String(creditUpgrade.amount),currency:'CRD'},days:30}:null,
      settlement_methods:[...(credit.amount==null?[]:['credits']),...(external.length?['external']:[])],
    }:{}),
    show_in_panel:panel,...(action?{subscription_action:action}:{}),
    ...((p.kind==='feature'||credits&&p.kind==='photo')?{free_available:free}:{}),
    sku:p.sku,kind:p.kind,title:p.title,description:p.description,
    price:rub.amount==null?null:{amount:String(rub.amount),currency:'RUB'},
    original_price:rub.originalAmount==null?null:{amount:String(rub.originalAmount),currency:'RUB'},promo_key:rub.promoKey,
    subscription_days:p.subscription_days,duration_days:p.duration_days,subscription_tier:p.subscription_tier,feature_key:p.feature_key,
    purchase_variant:p.purchase_variant,scene_session_id:p.scene_session_id??(p.kind!=='subscription'?context?.scene_session_id??undefined:undefined),
    discount_percent:p.discount_percent,requires_chat:p.kind!=='subscription',
    upgrade:upgrade&&Number(upgrade.amount_rub)>0
      ?{subscription_change:'upgrade',base_sku:upgrade.base_sku,price:{amount:String(upgrade.amount_rub),currency:'RUB'},days:30}:null,
    providers:external,
   };
  });
  if(!credits)return {products,providers:fiatProviders,pricing_requires_chat:chatId==null};
  const item:{kind:'credit_topup';sku:string;title:string;description:string;price:null;original_price:null;promo_key:null;
   requires_chat:boolean;show_in_panel:boolean;upgrade:null;settlement_methods:string[];providers:string[];
   subscription_days?:never;subscription_action?:never;feature_key?:never;free_available?:never;purchase_variant?:never}={kind:'credit_topup',sku:creditTopupSku,title:'Credits',description:'Midnight Persona credits',price:null,original_price:null,promo_key:null,
   requires_chat:false,show_in_panel:false,upgrade:null,settlement_methods:['external'],providers:Object.keys(topup.quotes)};
  const baseCreditPrice=(amount?:number|null)=>amount!=null&&Number.isSafeInteger(amount)&&amount>0&&amount<=maxCommerceAmount?amount:null;
  const actionPrice=(feature:string)=>baseCreditPrice(config.MEDIA_ACTION_PLANS_JSON.find(plan=>plan.feature_key===feature)?.amount_crd);
  return {
   products:[...products,item],providers:[...new Set([...fiatProviders,...item.providers])],pricing_requires_chat:chatId==null,credit_topup:topup,
   credit_price_reference:{
    photo_unlock:baseCreditPrice(config.MEDIA_PHOTO_PLANS_JSON.find(plan=>plan.sku==='payment_media_1')?.amount_crd),
    fast_scene_skip:actionPrice('fast_scene_skip'),
    video_unlock:actionPrice('video_unlock'),
    scene_unlock:actionPrice('scene_unlock'),
    video_pass:actionPrice('video_pass'),
   },
  };
 }
 async receiptByClient(userId:string,clientId:string){
  const purchase=await this.repository.findByClient(userId,clientId);
  if(!purchase)throw new WebError(404,'purchase_not_found');
  return this.publicPurchase(purchase);
 }
 async entitlements(userId:string,identity?:WebIdentity){
  const rights=await this.repository.getEntitlements(userId);
  if(!config.webCredits.enabled)return rights;
  const state=await this.repository.creditState(userId,identity);
  return {...rights,credit_balance:state.balance,credit_hold:state.held,credit_eligible:verifiedMethods(identity).length>0};
 }
 async photoPanel(userId:string,code:string,mediaId:string,current?:string){
  await this.consent(userId);const context=await this.repository.getContext(userId,code);
  return this.repository.photoPanels.get(userId,code,mediaId,current,await this.plans(userId,context.chat_id));
 }
 async photoPanelAction(userId:string,code:string,mediaId:string,input:{client_message_id:string;action:WebPhotoPanelAction;current_media_id?:string}){
  await this.consent(userId);const context=await this.repository.getContext(userId,code);
  return this.repository.photoPanels.act(userId,code,mediaId,input,await this.plans(userId,context.chat_id));
 }
 async gallery(userId:string,code:string){
  const result=await this.repository.gallery(userId,code);
  if(!config.MEDIA_VIDEO_ENABLED)return result;
  const offers=await this.repository.getOffers(userId,code,result.media.map(media=>media.media_id));
  const states=await this.repository.videos.contexts(offers);
  return {...result,media:result.media.map(media=>{
   const state=states.get(media.media_id);
   if(!state)return {...media,animation_available:false};
   const delivery=state.delivery?.source==='web'?state.delivery:null;
   return {...media,animation_available:webVideoAvailability(state).animation_available,video_access:state.full_active?'full':state.video_pass_active?'video_pass':null,...(delivery?{video_delivery_id:delivery.delivery_id,video_delivery_status:delivery.status,ready_at:this.repository.videos.publicDelivery(delivery).ready_at}:{})};
  })};
 }
 async videoAvailability(userId:string,code:string,mediaId:string){
  if(!config.MEDIA_VIDEO_ENABLED)throw new WebError(409,'video_disabled');
  const offer=await this.repository.getOffer(userId,code,mediaId);
  if(!offer)throw new WebError(404,'media_offer_not_found');
  const state=await this.repository.videos.context(offer);
  return {media_id:mediaId,...webVideoAvailability(state),video_id:state.video?.video_id??null,full_active:state.full_active,video_pass_active:state.video_pass_active,gift_available:Boolean(state.gift_available),panel_delivered:state.panel_delivered,scene_session_id:offer.scene_session_id,...(state.delivery?.source==='web'?{delivery:this.repository.videos.publicDelivery(state.delivery)}:{})};
 }
 async videoAccess(userId:string,id:string){
  await this.consent(userId);
  return this.repository.videos.access(userId,id);
 }
 start(telegramSweep?:()=>Promise<void>,onError:(error:unknown)=>void=()=>{}) {
  if (this.stopRecovery) return;
  this.stopRecovery = startCommerceRecovery(async()=>{
    const sweeps = [this.recoverPending()];
    if (telegramSweep) sweeps.push(telegramSweep());
    const results = await Promise.allSettled(sweeps);
    for (const result of results) if (result.status==='rejected') onError(result.reason);
  },onError);
 }
 async stop(){await this.stopRecovery?.();this.stopRecovery=null;}
 async unlock(userId:string,code:string,mediaId:string,input:Omit<PurchaseInput,'sku'>,identity?:WebIdentity){
  await this.consent(userId);
  // Explicit purchase retries must recover their original receipt, even after delivery.
  if(input.provider || input.settlement){
   const offer=await this.repository.getOffer(userId,code,mediaId);
   if(!offer)throw new WebError(404,'media_offer_not_found');
   return this.purchase(userId,{...input,chat_code:code,sku:offer.sku,media_id:mediaId},identity);
  }
  const free=await this.repository.unlockFree(userId,code,mediaId);
  if(free.unlocked)return free;
  throw new WebError(402,'payment_required');
 }
 /** Server-only producer. Existing Media Commerce decides eligibility and pricing first. */
 async prepareOffer(userId:string,code:string,input:{media_id:string;sku:string;media_signature:string;scene_session_id?:string;debounce_revision?:number}){
  const context=await this.repository.getContext(userId,code);
  const plan=(await this.plans(userId,context.chat_id)).find(x=>x.sku===input.sku&&x.kind==='photo');
  if(!plan)throw new WebError(404,'product_not_found');
  const decision=await this.decisions.evaluate({interaction_mode:'prepare_offer',source:'web',chat_id:context.chat_id,scene_session_id:context.scene_session_id,turn_no:Math.max(0,context.turn_no),scene_turn_no:Math.max(0,context.scene_turn_no??0),media_signature:input.media_signature,photo_sku:input.sku,base_price_xtr:plan.amount_xtr,should_offer:true});
  if(!decision.has_media_offer)return {offered:false};
  const offer=await this.repository.recordOffer(userId,code,{...input,scene_session_id:input.scene_session_id??context.scene_session_id,turn_no:context.turn_no,scene_turn_no:context.scene_turn_no,price:photoPrice(decision.price_required??0,plan),price_required:decision.price_required??0});
  return {offered:true,media_id:offer.media_id,media_kind:'photo',price_required:decision.price_required};
 }
}
