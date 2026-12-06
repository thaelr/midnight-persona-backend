import { sql, queryRows as r, toIsoTimestamp as iso } from '../../db.js';
import { WebError, type WebEvent } from '../../web/types.js';
import type {WebCommerceContext,WebCommerceQuote,WebMediaOffer} from '../../web/commerceTypes.js';
import {loadWebCommerceContext} from '../chats/webCommerceContext.js';
import {MediaCatalogRepository} from './catalogRepository.js';
import type {WebVideoAccess} from './webVideoAccess.js';
import {photoEvents} from '../access/webEntitlements.js';
type Row=Record<string,any>;
type PhotoEventQuery=Pick<typeof sql,'unsafe'>;

// The first saved photo owns the panel's dialogue turn, including after regeneration.
const panelColumns=`o.panel_id::text,
 first_value(o.media_id::text) OVER panel AS panel_media_id,
 't:'||first_value(o.turn_no) OVER panel AS anchor_message_id`;
const panelWindow='PARTITION BY o.chat_id,o.scene_session_id,o.panel_id ORDER BY o.created_at,o.media_id';

export async function publishPhotoOffer(query:PhotoEventQuery,offer:Row){
 const data={media_id:offer.media_id,media_kind:'photo',sku:offer.sku,scene_session_id:offer.scene_session_id,
   conditions:offer.conditions,price:offer.conditions.price,price_required:offer.conditions.price_required};
 await r(query,`SELECT app_private.web_publish($2,'media_offer',$5::text::jsonb||jsonb_build_object(
   'panel_id',o.panel_id::text,'panel_media_id',o.media_id,'turn_no',o.turn_no,'anchor_message_id','t:'||o.turn_no))
   FROM app_private.web_media_offers o WHERE o.user_id=$1 AND o.chat_id=$2 AND o.scene_session_id=$3 AND o.panel_id=$4
   ORDER BY o.created_at,o.media_id LIMIT 1`,[offer.user_id,offer.chat_id,offer.scene_session_id,offer.panel_id,JSON.stringify(data)]);
}

/** Resolve old journal entries inside the already authorized, repeatable-read events transaction. */
export async function hydratePhotoEvents(query:typeof sql,userId:string,chatId:string|number,characterId:number,events:WebEvent[]){
 // A stored URL is not an entitlement. Only the authorized catalog result
 // below may contribute one to a Web photo event.
 for(const event of events){
   if((event.type==='media_offer'||event.type==='media_unlocked') && event.data.media_kind==='photo' &&
      (event.data.source==null||event.data.source==='web'))delete event.data.photo_url;
 }
 const requested=events.filter(e=>e.data.media_kind==='photo' && typeof e.data.scene_session_id==='string' &&
   typeof e.data.media_id==='string' && (e.type==='media_unlocked' && (e.data.source==null||e.data.source==='web') ||
     e.type==='media_offer' && (!e.data.anchor_message_id||!e.data.panel_media_id||!e.data.panel_id||e.data.turn_no==null)))
   .map(e=>({cursor:e.cursor,media_id:e.data.media_id,scene:e.data.scene_session_id,unlock:e.type==='media_unlocked'}));
 if(!requested.length)return events;
 const bindings=await r(query,`WITH requested AS (
   SELECT * FROM jsonb_to_recordset($3::text::jsonb) AS q(cursor text,media_id text,scene text,unlock boolean)
 ), panels AS (
   SELECT o.media_id::text,o.scene_session_id,${panelColumns},first_value(o.turn_no) OVER panel AS turn_no
   FROM app_private.web_media_offers o WHERE o.user_id=$1 AND o.chat_id=$2
    AND o.scene_session_id IN (SELECT scene FROM requested) WINDOW panel AS (${panelWindow})
 )
 SELECT q.cursor,p.*,q.unlock AND EXISTS(
   SELECT 1 FROM public.chat_messages m JOIN public.media_catalog mc ON mc.uuid=m.payload_json->>'uuid' AND mc.character_i=$4
   WHERE m.chat_id=$2 AND m.scene_session_id=q.scene AND m.source='web' AND m.event_type=ANY($5::text[])
     AND m.payload_json->>'uuid'=q.media_id AND m.created_at<=e.created_at
     AND COALESCE(m.payload_json->>'action_kind','') NOT IN ('scene_start','fast_scene_skip')
 ) AS opened FROM requested q JOIN panels p ON p.scene_session_id=q.scene AND p.media_id=q.media_id
 JOIN app_private.web_events e ON e.chat_id=$2 AND e.cursor=q.cursor::bigint`,
 [userId,chatId,JSON.stringify(requested),characterId,photoEvents]);
 const photos=await new MediaCatalogRepository(query).loadPhotosByUuid(bindings.filter(b=>b.opened).map(b=>b.media_id));
 const byCursor=new Map(bindings.map(b=>[b.cursor,b]));
 return events.map(event=>{
   const panel=byCursor.get(event.cursor);
   if(!panel || (event.type==='media_unlocked'&&!panel.opened))return event;
   return {...event,data:{...event.data,panel_id:panel.panel_id,panel_media_id:panel.panel_media_id,
     anchor_message_id:panel.anchor_message_id,turn_no:panel.turn_no,
     ...(event.type==='media_unlocked'?{photo_url:photos.get(panel.media_id)?.photo_url??null}:{})}};
 });
}
export async function recordOffer(query:typeof sql,userId:string,code:string,offer:{media_id:string;sku:string;media_signature:string;panel_id?:number;scene_session_id?:string|null;turn_no?:number;scene_turn_no?:number|null;price?:{amount:string;currency:string}|null;price_required?:number;debounce_revision?:number}):Promise<WebMediaOffer>{
  return query.begin(async tx=>{
   const context=await loadWebCommerceContext(tx,userId,code,true);
   if(!context.scene_session_id||(offer.scene_session_id&&offer.scene_session_id!==context.scene_session_id))throw new WebError(409,'stale_scene');
   if(offer.debounce_revision!==undefined&&offer.debounce_revision!==Number(context.debounce_revision))throw new WebError(409,'stale_revision');
   const media=(await r(tx,"SELECT uuid FROM public.media_catalog WHERE uuid=$1::text AND character_i=$2 AND scene_hint=$3 AND status='ready'",[offer.media_id,context.character_i,offer.media_signature]))[0];
   if(!media)throw new WebError(404,'media_not_found');
   const conditions={price:offer.price??null,price_required:offer.price_required??null};
   const row=(await r(tx,"INSERT INTO app_private.web_media_offers(user_id,chat_id,scene_session_id,media_id,sku,media_signature,panel_id,turn_no,scene_turn_no,conditions) VALUES($1,$2,$3,$4::uuid,$5,$6,COALESCE($7::bigint,nextval('app_private.web_panel_id_seq')),$8,$9,$10::text::jsonb) ON CONFLICT(chat_id,scene_session_id,media_id) DO UPDATE SET sku=EXCLUDED.sku,media_signature=EXCLUDED.media_signature,conditions=EXCLUDED.conditions RETURNING *",[userId,context.chat_id,context.scene_session_id,offer.media_id,offer.sku,offer.media_signature,offer.panel_id??null,offer.turn_no??context.turn_no,offer.scene_turn_no??context.scene_turn_no,JSON.stringify(conditions)]))[0]!;
   await publishPhotoOffer(tx,row);
   return {...context,...row,chat_id:Number(row.chat_id),turn_no:Number(row.turn_no),scene_turn_no:row.scene_turn_no==null?null:Number(row.scene_turn_no),panel_id:Number(row.panel_id),media_kind:'photo'} as WebMediaOffer;
  });
 }

export async function getOffer(query:typeof sql,userId:string,code:string,mediaId:string):Promise<WebMediaOffer|null>{
  const context=await loadWebCommerceContext(query,userId,code);
  const row=(await r(query,"SELECT * FROM app_private.web_media_offers WHERE user_id=$1 AND chat_id=$2 AND scene_session_id=$3 AND media_id=$4::uuid",[userId,context.chat_id,context.scene_session_id,mediaId]))[0];
  return row?{...context,...row,chat_id:Number(row.chat_id),turn_no:Number(row.turn_no),scene_turn_no:row.scene_turn_no==null?null:Number(row.scene_turn_no),panel_id:Number(row.panel_id),media_kind:'photo'} as WebMediaOffer:null;
 }

export async function getOffers(query:typeof sql,userId:string,code:string,mediaIds:string[]):Promise<WebMediaOffer[]>{
  if(!mediaIds.length)return [];
  const context=await loadWebCommerceContext(query,userId,code);
  const result=await query.unsafe<Row[]>("SELECT * FROM app_private.web_media_offers WHERE user_id=$1 AND chat_id=$2 AND scene_session_id=$3 AND media_id=ANY($4::uuid[])",[userId,context.chat_id,context.scene_session_id,mediaIds]);
  return result.map(row=>({...context,...row,chat_id:Number(row.chat_id),turn_no:Number(row.turn_no),scene_turn_no:row.scene_turn_no==null?null:Number(row.scene_turn_no),panel_id:Number(row.panel_id),media_kind:'photo'}) as WebMediaOffer);
 }

export async function gallery(query:typeof sql,videos:WebVideoAccess,userId:string,code:string){
  const c=await loadWebCommerceContext(query,userId,code);
  const owned=await r(query,`WITH openings AS (
   SELECT m.payload_json->>'uuid' AS media_id,m.created_at,m.chat_id,m.scene_session_id,m.source,m.payload_json->>'action_kind' AS action_kind,
    COALESCE(m.payload_json->>'action_kind','') IN ('scene_start','fast_scene_skip') AS is_start,
    row_number() OVER (PARTITION BY m.payload_json->>'uuid' ORDER BY m.created_at,m.id) AS ordinal
   FROM public.chat_messages m JOIN public.chat_state s USING(chat_id)
   JOIN public.media_catalog mc ON mc.uuid=m.payload_json->>'uuid' AND mc.character_i=$2
   WHERE s.user_id=$1 AND m.event_type=ANY($3::text[])
  ) SELECT DISTINCT ON (media_id,chat_id,scene_session_id,source,is_start) media_id,created_at::text,chat_id,scene_session_id,source,action_kind,is_start,ordinal=1 AS first_owned
    FROM openings WHERE ordinal=1 OR (chat_id=$4 AND source='web' AND NOT is_start)
    ORDER BY media_id,chat_id,scene_session_id,source,is_start,ordinal`,[userId,c.character_i,photoEvents,c.chat_id]);
  const catalog=new MediaCatalogRepository(query);
  const mediaById=await catalog.loadPhotosByUuid(owned.map(item=>String(item.media_id)));
  const panelOffers=await r(query,`SELECT o.media_id::text,o.sku,o.scene_session_id,o.created_at::text,o.conditions,${panelColumns}
   FROM app_private.web_media_offers o WHERE o.user_id=$1 AND o.chat_id=$2
   WINDOW panel AS (${panelWindow}) ORDER BY o.created_at,o.media_id`,[userId,c.chat_id]);
  const bySceneAndPhoto=new Map(panelOffers.map(row=>[JSON.stringify([row.scene_session_id,row.media_id]),row]));
  const represented=new Set<string>();
  const unlocked=owned.flatMap(item=>{
   const key=JSON.stringify([item.scene_session_id,item.media_id]);
   const panel=item.source==='web'&&!item.is_start&&String(item.chat_id)===String(c.chat_id)?bySceneAndPhoto.get(key):undefined;
   if(!panel&&!item.first_owned)return [];
   if(panel)represented.add(key);
   return [{media_id:item.media_id,...(panel?{panel_id:panel.panel_id,panel_media_id:panel.panel_media_id,anchor_message_id:panel.anchor_message_id}:{}),media_kind:'photo',unlocked:true,created_at:iso(item.created_at),scene_session_id:item.scene_session_id,photo_url:catalog.resolveWebPhotoUrl(item.media_id,mediaById.get(item.media_id)?.photo_url??null,item.source,item.action_kind)}];
  });
  const offers=panelOffers.filter(row=>row.scene_session_id===c.scene_session_id&&!represented.has(JSON.stringify([row.scene_session_id,row.media_id])));
  const ownedIds=new Set(owned.map(item=>item.media_id));
  // In-flight deliveries must survive leaving a scene and closing the browser.
  // Reading their IDs does not claim or re-send them; the existing access route
  // performs that operation with the original delivery's claim token.
  const deliveries=await r(query,"SELECT * FROM app_private.video_deliveries WHERE user_id=$1 AND chat_id=$2 AND source='web' AND (requested_photo_uuid IS NOT NULL OR status<>'delivered') ORDER BY created_at,delivery_id",[userId,c.chat_id]);
  const current=offers.map(item=>({panel_id:item.panel_id,panel_media_id:item.panel_media_id,anchor_message_id:item.anchor_message_id,
   scene_session_id:item.scene_session_id,created_at:iso(item.created_at),media_id:String(item.media_id),media_kind:'photo',
   ...(ownedIds.has(item.media_id)?{unlocked:true,photo_url:mediaById.get(item.media_id)?.photo_url??null}:{unlocked:false,sku:item.sku,conditions:item.conditions})}));
  return {media:[...unlocked,...current],video_deliveries:deliveries.map(row=>videos.publicDelivery(row))};
 }
