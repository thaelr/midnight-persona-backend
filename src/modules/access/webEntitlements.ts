import { sql, queryRows as r, toIsoTimestamp as iso } from '../../db.js';
import { WebError } from '../../web/types.js';
import type {WebCommerceQuote} from '../../web/commerceTypes.js';
import {loadWebCommerceContext} from '../chats/webCommerceContext.js';
import {createHash,randomUUID} from 'node:crypto';
import {MediaCatalogRepository} from '../media/catalogRepository.js';
import {normalizeNextUnseen} from '../media/mediaAction.js';
import {resolvePhotoPlanBySku} from '../products/plans.js';
import {MediaEventRepository} from '../media/mediaEventRepository.js';
import {loadSceneAccessStatus,loadFreeCredits,redeemFreeSceneUnlock,redeemFreeFastSceneSkip,redeemFreePhotoUnlock} from './accessRepository.js';
import {calculateMediaPriceRequired,hasSceneAccess,hasVideoAccess,hasVideoGift} from './actionEligibility.js';
import {config} from '../../config.js';
import type {WebVideoAccess} from '../media/webVideoAccess.js';
import {VideoCommerceRepository} from '../media/videoRepository.js';
type DB=Pick<typeof sql,'unsafe'>;
export const photoEvents=['media.photo.unlocked.free','media.photo.unlocked.paid','media.photo.unlocked.subscription','media.photo.unlocked.scene_pass'];
export async function getEntitlements(query:DB,userId:string){
 const [row]=await r(query,`SELECT plan.sku AS subscription_sku,plan.expires_at AS subscription_until,
   u.entitlements_jsonb AS balances,plan.expires_at>statement_timestamp() AS subscription_active,plan.tier
   FROM public.users u CROSS JOIN LATERAL app_private.subscription_plan(u,statement_timestamp()) plan
   WHERE u.user_id=app_private.account_owner($1::varchar)`,[userId]);
 if(!row)throw new WebError(401,'account_not_found');
 const active=row.subscription_active===true;
 const full=active && row.tier==='full';
 return {subscription_sku:row.subscription_sku,subscription_until:iso(row.subscription_until),balances:row.balances,
   subscription_active:active,subscription_tier:full?'full':'base',full_active:full};
}

export function hasSceneFeatureGift(feature:string|undefined,balances:{free_scene_unlocks?:number;free_fast_scene_skips?:number}|null|undefined) {
 return (feature==='scene_unlock' && Number(balances?.free_scene_unlocks)>0)
   || (feature==='fast_scene_skip' && Number(balances?.free_fast_scene_skips)>0);
}

type FreeFeatureReceipt={available:boolean;fulfilled:boolean;feature_key:string;operation_id?:string;video_delivery_id?:string;reason?:string};
export const featureToken=(userId:string,clientId:string)=>'web_free_feature_'+createHash('sha256').update(userId+':'+clientId).digest('hex').slice(0,32);

export async function freeFeatureReceipt(db:DB,userId:string,clientId:string){
 const members=await r(db,'SELECT user_id FROM app_private.account_members($1::varchar)',[userId]);
 const tokens=members.flatMap(member=>{
  const token=featureToken(member.user_id,clientId);
  return [token,'gift:'+token];
 });
 const found=await r(db,"SELECT payload_json FROM public.interaction_tokens WHERE token=ANY($1::text[]) AND payload_json ? 'web_receipt' LIMIT 2",[tokens]);
 if(found.length>1)throw new WebError(409,'idempotency_conflict');
 return found[0]??null;
}

export async function findFreeFeature(db:DB,userId:string,clientId:string,identity:string):Promise<FreeFeatureReceipt|null>{
 const row=await freeFeatureReceipt(db,userId,clientId);
 if(!row)return null;
 if(row.payload_json.request_identity!==identity)throw new WebError(409,'idempotency_conflict');
 return row.payload_json.web_receipt as FreeFeatureReceipt;
}

export async function redeemFreeFeature(query:typeof sql,videos:WebVideoAccess,userId:string,quote:WebCommerceQuote,clientId:string,identity:string):Promise<FreeFeatureReceipt>{
  if(quote.kind!=='feature'||!quote.feature_key||!quote.chat_code)return {available:false,fulfilled:false,feature_key:quote.feature_key??''};
  const feature=quote.feature_key, token=featureToken(userId,clientId);
  const unavailable={available:false,fulfilled:false,feature_key:feature};
  return query.begin(async tx=>{
   await r(tx,"SELECT pg_advisory_xact_lock(hashtextextended($1,0))",['web-purchase:'+userId+':'+clientId]);
   const previous=await findFreeFeature(tx,userId,clientId,identity);
   if(previous)return previous;
   const c=await loadWebCommerceContext(tx,userId,quote.chat_code!,true);
   await r(tx,"SELECT user_id FROM public.users WHERE user_id=$1 FOR UPDATE",[userId]);
   const prior=await findFreeFeature(tx,userId,clientId,identity);
   if(prior)return prior;
   const save=async(key:string,result:FreeFeatureReceipt)=>{
    await r(tx,"UPDATE public.interaction_tokens SET payload_json=payload_json||$2::text::jsonb WHERE token=$1",[key,JSON.stringify({request_identity:identity,web_receipt:result})]);
    return result;
   };
   if(feature==='video_unlock'||feature==='video_pass'){
    if(c.scene_session_id!==quote.scene_session_id||!c.scene_session_id)throw new WebError(409,'stale_scene');
    const offer=await new VideoCommerceRepository(tx as unknown as typeof sql).passOfferContext(c.chat_id,c.scene_session_id,'web');
    if(hasVideoAccess(offer))throw new WebError(409,'video_already_available');
    if(!hasVideoGift(feature,offer))return unavailable;
    let deliveryId:string|undefined;
    const giftToken='gift:'+token;
    if(quote.video_id&&quote.panel_id&&quote.requested_photo_uuid){
     const delivery=await videos.prepare({request_key:token,chat_id:c.chat_id,scene_session_id:c.scene_session_id,
      video_id:quote.video_id,media_signature:quote.media_signature,requested_photo_uuid:quote.requested_photo_uuid,
      photo_message_id:quote.panel_id,allow_web_gift:true,gift_feature:feature,gift_duration_days:config.SCENE_ACCESS_DAYS},tx);
     deliveryId=delivery.delivery_id;
    }else{
     if(feature!=='video_pass'||!offer.available)throw new WebError(409,'video_unavailable');
     await r(tx,"INSERT INTO public.interaction_tokens(token,kind,chat_id,scene_session_id,turn_no,action_kind,status,payload_json) VALUES($1,'button_callback',$2,$3,$4,'free_video_pass','active',$5::text::jsonb)",
      [giftToken,c.chat_id,c.scene_session_id,c.turn_no,JSON.stringify({feature_key:feature,user_id:userId,source:'web',duration_days:config.SCENE_ACCESS_DAYS})]);
     const [grant]=await r(tx,'SELECT public.media_redeem_free_video_pass($1,$2) AS granted',[giftToken,c.chat_id]);
     if(grant?.granted!==1)throw new WebError(409,'free_feature_unavailable');
    }
    return save(giftToken,{available:true,fulfilled:true,feature_key:feature,...(deliveryId?{video_delivery_id:deliveryId}:{})});
   }
   if(!['scene_unlock','fast_scene_skip'].includes(feature))return unavailable;
   const action=feature==='scene_unlock'?'free_scene_unlock':'free_fast_scene_skip';
   const fingerprint=createHash('sha256').update(JSON.stringify({chat_code:quote.chat_code,sku:quote.sku,feature_key:feature})).digest('hex');
   let stored=(await r(tx,"SELECT * FROM public.interaction_tokens WHERE token=$1 FOR UPDATE",[token]))[0];
   if(stored&&stored.payload_json.request_fingerprint!==fingerprint)throw new WebError(409,'idempotency_conflict');
   if(stored?.status==='fulfilled')return {available:true,fulfilled:true,feature_key:feature,operation_id:stored.payload_json.web_event_id as string};
   if(!stored){
    if(c.scene_session_id!==quote.scene_session_id||!c.scene_session_id)throw new WebError(409,'stale_scene');
    const state=await loadSceneAccessStatus(tx as unknown as typeof sql,{chat_id:c.chat_id,scene_session_id:c.scene_session_id});
    if(feature==='scene_unlock'&&state&&hasSceneAccess(state))return {available:true,fulfilled:true,feature_key:feature,reason:'already_entitled'};
    const credits=await loadFreeCredits(tx as unknown as typeof sql,c.chat_id);
    if(!hasSceneFeatureGift(feature,credits))return {available:false,fulfilled:false,feature_key:feature};
    const eventId=randomUUID();
    const payload={source:'web',feature_key:feature,...(feature==='scene_unlock'?{duration_days:config.SCENE_ACCESS_DAYS}:{}),request_fingerprint:fingerprint,web_event_id:eventId,web_quote:quote};
    stored=(await r(tx,"INSERT INTO public.interaction_tokens(token,kind,chat_id,scene_session_id,turn_no,action_kind,payload_json) VALUES($1,'button_callback',$2,$3,$4,$5,$6::text::jsonb) RETURNING *",[token,c.chat_id,c.scene_session_id,c.turn_no,action,JSON.stringify(payload)]))[0]!;
   }
   const snapshot=stored.payload_json.web_quote as WebCommerceQuote;
   const result=feature==='scene_unlock'?await redeemFreeSceneUnlock(tx as unknown as typeof sql,token,c.chat_id):await redeemFreeFastSceneSkip(tx as unknown as typeof sql,token,c.chat_id);
   if(!result?.redeemed&&!result?.already_consumed&&!result?.already_fulfilled)throw new WebError(409,result?.reason??'free_feature_unavailable');
   const eventId=stored.payload_json.web_event_id as string;
   if(feature==='fast_scene_skip'&&!result.already_fulfilled){
    const envelope={event_id:eventId,user_id:userId,chat_id:c.chat_id,character_i:snapshot.character_i,scene_mode:'fast',source:'web',action:'reset',data:{client_message_id:'free-feature:'+clientId,entry_mode:'fast_scene_skip',payment_token:token,feature_key:feature}};
    await r(tx,"INSERT INTO app_private.web_operations(event_id,user_id,chat_id,client_message_id,action,fingerprint,envelope) VALUES($1::uuid,$2,$3,$4,'reset',$5,$6::text::jsonb) ON CONFLICT(chat_id,client_message_id) DO NOTHING",[eventId,userId,c.chat_id,'free-feature:'+clientId,fingerprint,JSON.stringify(envelope)]);
   }else if(result.redeemed){
    await r(tx,"SELECT app_private.web_publish($1,'operation_status',$2::text::jsonb)",[c.chat_id,JSON.stringify({operation_id:eventId,action:feature,status:'completed'})]);
   }
   return save(token,{available:true,fulfilled:feature==='scene_unlock'||result.already_fulfilled===true,feature_key:feature,operation_id:eventId});
  });
 }

export async function isUnlocked(db:DB,userId:string,mediaId:string):Promise<boolean>{
  return (await r(db,"SELECT 1 FROM public.chat_messages m JOIN public.chat_state c USING(chat_id) WHERE c.user_id=$1 AND m.event_type=ANY($2::text[]) AND m.payload_json->>'uuid'=$3 LIMIT 1",[userId,photoEvents,mediaId])).length>0;
 }

export async function unlockFree(query:typeof sql,userId:string,code:string,mediaId:string,quote?:WebCommerceQuote){
  return query.begin(async tx=>{
   const c=await loadWebCommerceContext(tx,userId,code,true);
   const catalog=new MediaCatalogRepository(tx as unknown as typeof sql);
   const events=new MediaEventRepository(tx as unknown as typeof sql);
   const offer=(await r(tx,"SELECT * FROM app_private.web_media_offers WHERE user_id=$1 AND chat_id=$2 AND scene_session_id=$3 AND media_id=$4::uuid",[userId,c.chat_id,c.scene_session_id,mediaId]))[0];
   if(!offer){
    if(quote)throw new WebError(409,'stale_media_offer');
    throw new WebError(404,'media_offer_not_found');
   }
   if(quote && (quote.chat_id!==c.chat_id||quote.scene_session_id!==c.scene_session_id||quote.media_id!==mediaId||quote.sku!==offer.sku))throw new WebError(409,'stale_media_offer');
   const delivered={unlocked:true as const,media_id:mediaId,media_kind:'photo' as const,scene_session_id:String(offer.scene_session_id),panel_id:String(offer.panel_id)};
   if(await isUnlocked(tx,userId,mediaId)){
    const media=await catalog.loadPhotoByUuid(mediaId);
    if(!media?.photo_url)throw new WebError(409,'media_unavailable');
    return {...delivered,photo_url:media.photo_url};
   }
   const basePrice=quote ? (quote.amount_xtr??1) : resolvePhotoPlanBySku(offer.sku)?.amount_xtr;
   if(basePrice==null)throw new WebError(404,'product_not_found');
   const input={chat_id:c.chat_id,scene_session_id:c.scene_session_id,turn_no:Number(offer.turn_no),scene_turn_no:offer.scene_turn_no==null?null:Number(offer.scene_turn_no),media_signature:offer.media_signature,base_price_xtr:basePrice,current_uuid:null,target_message_id:Number(offer.panel_id),action_kind:'photo_request',requested_action:'photo_request',invoice_token:null,force_deliver_after_payment:false,paid_access_mode:null,callback_valid:true,panel_text:null,panel_entities_json:[]};
   const ctx=await catalog.loadMediaContext(input);
   const next=normalizeNextUnseen(ctx.next_unseen_json);
   if(!next||next.uuid!==mediaId)throw new WebError(409,'media_context_stale');
   const required=calculateMediaPriceRequired({source:'web',subscription_active:ctx.subscription_active===true,scene_access_active:ctx.scene_access_active===true,free_photos_today:(ctx.free_photos_today??0)+(ctx.pending_free_photos??0),base_price_xtr:basePrice});
   await r(tx,"SELECT set_config('app_private.media_source','web',true)");
   if(required===0){
    const mode=ctx.subscription_active?'subscription':ctx.scene_access_active?'scene_pass':'free';
    await events.storePhotoEvent({...input,event_type:'media.photo.unlocked.'+mode,uuid:mediaId,panel_message_id:Number(offer.panel_id),price_xtr:0,access_mode:mode,action_kind:'photo_request',fulfillment_invoice_token:null,next_invoice_token:null,next_invoice_link:null,price_required:0});
   }else{
    if(config.webCredits.enabled){
     const gifts=await loadFreeCredits(tx as unknown as typeof sql,c.chat_id);
     if((gifts?.free_photo_unlocks??0)<=0)return {unlocked:false as const,media_id:mediaId,media_kind:'photo' as const,reason:'payment_required'};
    }
    const token='web_free_'+createHash('sha256').update(userId+':'+c.chat_id+':'+c.scene_session_id+':'+mediaId).digest('hex').slice(0,32);
    const payload={source:'web',...(config.webCredits.enabled?{credit_photo_policy:true}:{}),media_signature:offer.media_signature,target_message_id:Number(offer.panel_id),base_price_xtr:basePrice,scene_turn_no:input.scene_turn_no,requested_action:'photo_request'};
    await r(tx,"INSERT INTO public.interaction_tokens(token,kind,chat_id,scene_session_id,turn_no,action_kind,payload_json) VALUES($1,'button_callback',$2,$3,$4,'free_photo_unlock',$5::text::jsonb) ON CONFLICT(token) DO UPDATE SET payload_json=public.interaction_tokens.payload_json||EXCLUDED.payload_json WHERE public.interaction_tokens.status='active' AND public.interaction_tokens.chat_id=EXCLUDED.chat_id AND public.interaction_tokens.action_kind=EXCLUDED.action_kind",[token,c.chat_id,c.scene_session_id,input.turn_no,JSON.stringify(payload)]);
    const redeemed=await redeemFreePhotoUnlock(tx as unknown as typeof sql,token,c.chat_id,config.webCredits.enabled?0:undefined);
    if(!redeemed?.redeemed&&!redeemed?.already_consumed&&!redeemed?.already_fulfilled)return {unlocked:false as const,media_id:mediaId,media_kind:'photo' as const,reason:redeemed?.reason??'payment_required'};
    const selected=redeemed.payload_json?.free_photo_uuid;
    if(selected!==mediaId)throw new WebError(409,'media_context_stale');
    await events.finalizeFreePhotoUnlock({chat_id:c.chat_id,scene_session_id:c.scene_session_id,turn_no:input.turn_no,scene_turn_no:input.scene_turn_no,token,media_signature:offer.media_signature,uuid:mediaId,panel_message_id:Number(offer.panel_id)});
   }
   return {...delivered,photo_url:next.photo_url};
  });
 }
