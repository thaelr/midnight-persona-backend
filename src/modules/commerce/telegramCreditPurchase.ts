import { randomUUID } from 'node:crypto';
import { queryRows, type sql } from '../../db.js';
import {config} from '../../config.js';
import { debitCreditPurchase } from './creditSettlement.js';
import { WebError } from '../../web/types.js';
import { MediaCommerceRepository } from '../../application/mediaCommerceRepository.js';
import { VideoCommerceRepository } from '../media/videoRepository.js';
import { getEntitlements, hasSceneFeatureGift } from '../access/webEntitlements.js';
import { baseConflictsWithFull, eligibleWebUpgrade } from '../access/webUpgradeEligibility.js';
import { calculateMediaPriceRequired, hasSceneAccess, hasVideoAccess, hasVideoGift } from '../access/actionEligibility.js';
import { resolveWebProductPlans, webProductPrice } from '../products/webProductPlans.js';
import { getRequestContext } from '../../requestContext.js';

type Connection = typeof sql;
type Reader = Pick<Connection,'unsafe'>;
export type TelegramCreditIntent = {callback_token:string;chat_id:number;telegram_chat_id:number;target_message_id:number};
export type TelegramCreditPurchase = TelegramCreditIntent & {purchase_id:string;payment_token:string};
export type TelegramCreditDebit = TelegramCreditPurchase & {balance:number;debited:boolean;already_paid:boolean};

const numberOrNull = (value:unknown) => value == null ? null : Number(value);
const textOrNull = (value:unknown) => typeof value==='string' && value.length ? value : null;
function quoteRejected(reason: string, code: 'stale_offer' | 'price_changed' = 'stale_offer') {
 const request = getRequestContext();
 if(request)console.info(JSON.stringify({event:'telegram_credit_offer_rejected',request_id:request.requestId,code,reason}));
 return new WebError(409,code);
}
const purchaseFields = `p.purchase_id,p.payment_token,p.chat_id,p.quote->>'callback_token' AS callback_token,
 p.quote->>'telegram_chat_id' AS telegram_chat_id,p.quote->>'panel_id' AS target_message_id`;
const fromRow=(p:Record<string,any>):TelegramCreditPurchase=>({
 purchase_id:p.purchase_id, payment_token:p.payment_token, callback_token:p.callback_token,
 chat_id:Number(p.chat_id), telegram_chat_id:Number(p.telegram_chat_id),target_message_id:Number(p.target_message_id)
});

export async function getTelegramCreditState(query:Reader,chatId:number,telegramId:number){
 const [row]=await queryRows(query,`SELECT app_private.account_owner(c.user_id) AS user_id,s.balance::text,s.held FROM public.chat_state c
 JOIN public.user_identities i ON i.provider='telegram' AND i.external_id=$2 AND app_private.account_owner(i.user_id)=app_private.account_owner(c.user_id)
 CROSS JOIN LATERAL app_private.credit_state(c.user_id) s WHERE c.chat_id=$1`,[chatId,String(telegramId)]);
 if(!row)return null;
 const balance=Number(row.balance);
 if(!Number.isSafeInteger(balance)||balance<0)throw new WebError(500,'invalid_credit_balance');
 return {user_id:String(row.user_id),balance,held:row.held===true};
}

export async function pendingTelegramCreditFulfillments(query:Reader,limit=50):Promise<TelegramCreditPurchase[]>{
 const rows=await queryRows(query,`SELECT ${purchaseFields} FROM app_private.web_purchases p
 JOIN public.interaction_tokens t ON t.token=p.payment_token
 WHERE p.channel='telegram' AND p.provider='credits' AND p.status IN ('paid','fulfillment_pending')
 AND p.credit_review IS NULL AND p.error_code IS NULL AND t.status IN ('paid','fulfilled') AND t.failure_reason IS NULL
 AND COALESCE((t.payload_json->>'telegram_delivery_until')::timestamptz,'-infinity')<now()
 ORDER BY COALESCE((t.payload_json->>'telegram_delivery_until')::timestamptz,p.created_at),p.purchase_id LIMIT $1`,[Math.min(100,Math.max(1,limit))]);
 return rows.map(fromRow);
}

async function currentQuote(db:Connection, input:TelegramCreditIntent, chat:Record<string,any>, callback:Record<string,any>){
 const payload=callback.payload_json as Record<string,unknown>;
 const repo=new MediaCommerceRepository(db), videos=new VideoCommerceRepository(db);
 const plans=await resolveWebProductPlans(repo,videos,input.chat_id,'telegram');
 const feature=payload.feature_key, plan=plans.find(p=>p.sku===payload.sku);
 if(!plan)throw quoteRejected('sku_unavailable');
 if((plan.kind==='feature' && plan.feature_key!==feature) ||
    (plan.kind==='photo' && feature!=='photo_unlock') ||
    (plan.kind==='subscription' && plan.subscription_tier!==feature))throw quoteRejected('feature_mismatch');
 const scene=callback.scene_session_id;
 if(scene && scene!==chat.active_scene_session_id)throw quoteRejected('scene_changed');
 if(plan.kind!=='subscription' && (!scene || !chat.is_active))throw quoteRejected('scene_inactive');
 const rights=await getEntitlements(db,chat.owner_id);
 const upgrade=plan.kind==='subscription' ? eligibleWebUpgrade(plan,rights) : null;
 if(plan.kind==='subscription'){
  if(plan.subscription_tier==='full' && !config.MEDIA_VIDEO_ENABLED)throw quoteRejected('full_unavailable');
  const change=payload.subscription_change??'renew';
  if(baseConflictsWithFull(plan.subscription_tier,rights.full_active))throw quoteRejected('full_already_active');
  if((change==='upgrade')!==Boolean(upgrade) || (change==='upgrade' && upgrade?.base_sku!==payload.upgrade_base_sku))
   throw quoteRejected('subscription_upgrade_changed');
  if(plan.subscription_days!==Number(payload.subscription_days??payload.duration_days))
   throw quoteRejected('subscription_duration_changed');
 }
 const price=webProductPrice(plan,'CRD',upgrade);
 if(!price.amount || price.amount!==payload.quoted_crd)throw quoteRejected('credit_amount_changed','price_changed');
 if((payload.original_amount_crd??null)!==price.originalAmount)throw quoteRejected('original_amount_changed','price_changed');
 if((payload.promo_key_crd??null)!==price.promoKey)throw quoteRejected('promotion_changed','price_changed');
 const requested=textOrNull(payload.requested_photo_uuid??payload.current_uuid??payload.source_photo);
 const signature=textOrNull(payload.media_signature);
 const panel=input.target_message_id;
 const sceneRights=await repo.loadSceneAccessStatus({chat_id:input.chat_id,scene_session_id:scene});
 const gifts=await repo.loadFreeCredits(input.chat_id);
 if(hasSceneFeatureGift(plan.feature_key,gifts)||hasVideoGift(String(feature),gifts??{}))throw new WebError(409,'free_feature_available');
 if(feature==='scene_unlock' && sceneRights && hasSceneAccess(sceneRights))throw new WebError(409,'feature_already_available');
 if(plan.kind==='photo' || feature==='video_unlock' || feature==='video_pass'){
  const video=await videos.context({chat_id:input.chat_id,scene_session_id:scene,panel_message_id:panel,requested_photo_uuid:requested,media_signature:signature});
  if(!video.scene_active)throw quoteRejected('media_scene_inactive');
  if(requested && video.panel_photo_uuid!==requested)throw quoteRejected('panel_photo_changed');
  if(plan.kind==='photo'){
   const stats=await repo.loadOfferStats({chat_id:input.chat_id,scene_session_id:scene,turn_no:callback.turn_no,scene_turn_no:callback.scene_turn_no,
    media_signature:signature,base_price_xtr:plan.amount_xtr??1,should_offer:true});
   if(!signature || !stats.unseen_available)throw quoteRejected('photo_unavailable');
   if((gifts?.free_photo_unlocks??0)>0 || (sceneRights && hasSceneAccess(sceneRights)) ||
     calculateMediaPriceRequired({subscription_active:stats.subscription_active,scene_access_active:stats.scene_access_active,
       free_photos_today:(stats.free_photos_today??0)+(stats.pending_free_photos??0),base_price_xtr:plan.amount_xtr??1})===0)
    throw quoteRejected('photo_access_changed');
  }else{
   if(hasVideoAccess(video) || (video.panel_delivered && (feature==='video_unlock' || payload.purchase_context==='access_and_video')))
    throw new WebError(409,'video_already_available');
   if((feature==='video_unlock'||payload.video_id!=null) && (!video.video || video.video.video_id!==payload.video_id ||
      (payload.source_photo_uuid!=null && video.video.source_photo_uuid!==payload.source_photo_uuid)))throw quoteRejected('clip_changed');
   if(feature==='video_pass' && ((plan.purchase_variant??null)!==(payload.purchase_variant??null) ||
     (plan.paid_scene_unlock_token??null)!==(payload.paid_scene_unlock_token??null)))throw quoteRejected('scene_pass_variant_changed');
  }
 }
 const action=plan.kind==='photo'?'photo_payment':plan.kind==='feature'?'feature_payment':'subscription_payment';
 return {plan,price:Number(price.amount),action,requested,signature,scene};
}

export async function debitTelegramCredits(query:Connection,input:TelegramCreditIntent):Promise<TelegramCreditDebit>{
 return query.begin(async transaction=>{
  const tx=transaction as unknown as Connection;
  const [chat]=await queryRows(tx,`SELECT c.* FROM public.chat_state c WHERE c.chat_id=$1 FOR UPDATE`,[input.chat_id]);
  if(!chat)throw new WebError(403,'credit_account_conflict');
  const [actor]=await queryRows(tx,'SELECT app_private.lock_account_owner($1::varchar) AS owner_id',[chat.user_id]);
  if(!actor?.owner_id)throw new WebError(403,'credit_account_conflict');
  const owner=actor.owner_id;
  const wallet=await getTelegramCreditState(tx,input.chat_id,input.telegram_chat_id);
  if(!wallet)throw new WebError(403,'credit_account_conflict');
  const [previous]=await queryRows(tx,`SELECT ${purchaseFields},p.status,p.error_code,p.credit_review FROM app_private.web_purchases p
   WHERE p.channel='telegram' AND app_private.account_owner(p.user_id)=$1 AND p.quote->>'callback_token'=$2`,[owner,input.callback_token]);
  if(previous){
   const purchase=fromRow(previous);
   if(purchase.chat_id!==input.chat_id || purchase.target_message_id!==input.target_message_id || purchase.telegram_chat_id!==input.telegram_chat_id)throw quoteRejected('receipt_target_mismatch');
   if(previous.credit_review || previous.error_code || !['paid','fulfilled','fulfillment_pending'].includes(previous.status))throw new WebError(409,'payment_requires_review');
   return {...purchase,balance:wallet.balance,debited:false,already_paid:true};
  }
  if(wallet.held)throw new WebError(409,'credit_hold');
  const [consent]=await queryRows(tx,`SELECT 1 FROM public.users u WHERE u.user_id=$1 AND (
    (u.age_confirmed_at IS NOT NULL AND u.terms_accepted_at IS NOT NULL) OR EXISTS(
      SELECT FROM public.chat_state transport WHERE transport.source='telegram' AND transport.source_user_id=$2
      AND app_private.account_owner(transport.user_id)=u.user_id AND transport.terms_accepted_at IS NOT NULL))`,[owner,input.telegram_chat_id]);
  if(!consent)throw new WebError(403,'consent_required');
  const [callback]=await queryRows(tx,`SELECT * FROM public.interaction_tokens WHERE token=$1 AND chat_id=$2 AND kind='button_callback' AND action_kind='commerce_credit_pay'
    AND status='active' AND (expires_at IS NULL OR expires_at>clock_timestamp()) FOR UPDATE`,[input.callback_token,input.chat_id]);
  if(!callback)throw quoteRejected('callback_unavailable');
  const payload=callback.payload_json as Record<string,unknown>;
  if(Number(payload.telegram_chat_id)!==input.telegram_chat_id)throw quoteRejected('telegram_chat_mismatch');
  const [originalActor]=await queryRows(tx,'SELECT app_private.account_owner($1::varchar) AS owner',[textOrNull(payload.user_id)]);
  if(originalActor?.owner!==owner)throw new WebError(403,'credit_account_conflict');
  const panel=numberOrNull(payload.target_message_id);
  if(panel!==input.target_message_id && !(panel===null && ['subscription','daily_messages'].includes(String(payload.surface)) && payload.offer_id!=null &&
   payload.offer_id===chat.active_subscription_offer_id && Number(chat.active_subscription_offer_message_id)===input.target_message_id))
   throw quoteRejected(panel!==null ? 'panel_mismatch' : payload.offer_id!=null ? 'active_offer_mismatch' : 'panel_unbound');
  const {plan,price,action,requested,signature,scene}=await currentQuote(tx,input,{...chat,owner_id:owner},callback);
  const id=randomUUID(), token='tg_crd_'+randomUUID();
  const frozen={...payload,source:'telegram',user_id:owner,purchase_id:id,idempotency_key:id,callback_token:input.callback_token,chat_id:input.chat_id,action_kind:action,
    requested_action:plan.kind==='photo'?(requested?'photo_regen':'photo_request'):payload.requested_action,
    base_price_xtr:plan.amount_xtr??null,message_kind:payload.message_kind??(requested?'caption':'text'),
    scene_session_id:scene,target_message_id:input.target_message_id,telegram_chat_id:input.telegram_chat_id,
    photo_message_id:input.target_message_id,feature_key:plan.feature_key??(plan.kind==='photo'?'photo_unlock':null),
    photo_sku:plan.kind==='photo'?plan.sku:null,subscription_sku:plan.kind==='subscription'?plan.sku:null,subscription_tier:plan.subscription_tier??null,
    subscription_days:plan.subscription_days??null,duration_days:plan.duration_days??null,
    requested_photo_uuid:requested,current_uuid:requested,media_signature:signature,
    character_i:chat.character_i??chat.selected_character_i,turn_no:callback.turn_no,scene_turn_no:callback.scene_turn_no??null};
  const quote={kind:plan.kind,channel:'telegram',callback_token:input.callback_token,telegram_chat_id:input.telegram_chat_id,sku:plan.sku,amount:String(price),currency:'CRD',
   chat_id:input.chat_id,scene_session_id:scene,feature_key:frozen.feature_key,media_id:requested,video_id:payload.video_id??null,panel_id:input.target_message_id,payload:frozen};
  await queryRows(tx,`INSERT INTO public.interaction_tokens(token,kind,chat_id,scene_session_id,turn_no,scene_turn_no,payload_json,action_kind,sku,payment_source,amount,currency,amount_xtr,invoice_title,invoice_description,invoice_label,invoice_button_text)
   VALUES($1,'invoice_payload',$2,$3,$4,$5,$6::text::jsonb,$7,$8,'credits',$9,'CRD',$10,$11,$12,$11,$11)`,
   [token,input.chat_id,scene,callback.turn_no,callback.scene_turn_no,JSON.stringify(frozen),action,plan.sku,price,plan.amount_xtr,plan.title,plan.description]);
  await queryRows(tx,`INSERT INTO app_private.web_purchases(purchase_id,user_id,chat_id,client_id,fingerprint,provider,payment_token,quote,channel)
   VALUES($1,$2,$3,$4,$4,'credits',$5,$6::text::jsonb,'telegram')`,[id,owner,input.chat_id,'telegram:'+input.callback_token,token,JSON.stringify(quote)]);
  const balance=await debitCreditPurchase(tx,id,price);
  return {...input,purchase_id:id,payment_token:token,balance,debited:true,already_paid:false};
 });
}
