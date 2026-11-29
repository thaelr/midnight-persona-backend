import {webVideoAvailability} from '../access/videoEligibility.js';
import {config} from '../../config.js';
import {WebError} from '../../web/types.js';
import type {WebCommerceRepository} from '../commerce/webPurchaseRepository.js';
export async function requestVideo(repository:WebCommerceRepository,consent:(userId:string)=>Promise<void>,userId:string,code:string,mediaId:string,clientId:string,expectedVideoId?:string){
  await consent(userId);
  if(!config.MEDIA_VIDEO_ENABLED)throw new WebError(409,'video_disabled');
  const key=repository.videos.requestKey(userId,code,mediaId,clientId);
  const existing=await repository.videos.byRequest(userId,key);
  if(existing){
   if(expectedVideoId&&existing.video_id!==expectedVideoId)throw new WebError(409,'idempotency_conflict');
   return repository.videos.publicDelivery(existing);
  }
  const offer=await repository.getOffer(userId,code,mediaId);
  if(!offer)throw new WebError(404,'media_offer_not_found');
  const state=await repository.videos.context(offer);
  const availability=webVideoAvailability(state);
  if(!availability.animation_available||!state.video){
   const retry=await repository.videos.byRequest(userId,key);
   if(retry&&(!expectedVideoId||retry.video_id===expectedVideoId))return repository.videos.publicDelivery(retry);
   throw new WebError(409,'video_unavailable');
  }
  if(expectedVideoId&&state.video.video_id!==expectedVideoId)throw new WebError(409,'stale_video_offer');
  if(!availability.direct_available)throw new WebError(402,'video_payment_required');
  const delivery=await repository.videos.prepare({request_key:key,chat_id:offer.chat_id,scene_session_id:offer.scene_session_id,video_id:state.video.video_id,media_signature:offer.media_signature,requested_photo_uuid:offer.media_id,photo_message_id:offer.panel_id,allow_web_gift:true,gift_duration_days:config.SCENE_ACCESS_DAYS});
  return repository.videos.publicDelivery(delivery);
 }
