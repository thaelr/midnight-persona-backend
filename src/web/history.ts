import { WebError, type WebMessage } from './types.js';

/** Shared projection. history_chats binds ownership and the active scene in the caller's snapshot. */
export const WEB_HISTORY_CTE = `history AS (
 SELECT m.chat_id,'m:'||m.id AS id,'user'::text AS role,m.message_text AS text,m.source,m.scene_session_id,
  COALESCE(m.turn_no,0)::bigint AS turn_no,m.created_at,
  NULL::text AS media_kind,NULL::text AS media_id,NULL::text AS video_delivery_id,NULL::text AS photo_url,
  (SELECT o.client_message_id FROM app_private.web_operations o WHERE o.chat_id=m.chat_id AND o.event_id::text=m.source_event_id LIMIT 1) AS client_message_id,
  NULL::text AS opening_part,NULL::text AS action_kind
 FROM public.chat_messages m JOIN history_chats h USING(chat_id,scene_session_id)
 WHERE m.sender_type='user' AND m.message_text IS NOT NULL
 AND NOT (COALESCE(m.event_type,'') IN ('media.photo.unlocked.free','media.photo.unlocked.paid','media.photo.unlocked.subscription','media.photo.unlocked.scene_pass') AND m.payload_json->>'uuid' IS NOT NULL)
 UNION ALL
 SELECT t.chat_id,'u:'||t.n,'user',t.user_message,'telegram',t.scene_session_id,t.n,t.created_at,NULL,NULL,NULL,NULL,NULL,NULL,NULL
 FROM public.chat_turns t JOIN history_chats h USING(chat_id,scene_session_id) WHERE t.user_message IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM public.chat_messages m WHERE m.chat_id=t.chat_id AND m.scene_session_id=t.scene_session_id AND m.turn_no=t.n AND m.sender_type='user')
 UNION ALL
 SELECT t.chat_id,'t:'||t.n,'assistant',t.assistant_text,
  COALESCE((SELECT m.source FROM public.chat_messages m WHERE m.chat_id=t.chat_id AND m.scene_session_id=t.scene_session_id AND m.turn_no=t.n AND m.sender_type='user' ORDER BY m.id DESC LIMIT 1),'telegram'),
  t.scene_session_id,t.n,COALESCE(t.sent_at,t.updated_at,t.created_at),NULL,NULL,NULL,NULL,NULL,NULL,NULL
 FROM public.chat_turns t JOIN history_chats h USING(chat_id,scene_session_id) WHERE t.assistant_text IS NOT NULL
 UNION ALL
 SELECT m.chat_id,'t:'||m.turn_no,'assistant',m.message_text,m.source,m.scene_session_id,m.turn_no,m.created_at,NULL,NULL,NULL,NULL,NULL,NULL,NULL
 FROM public.chat_messages m JOIN history_chats h USING(chat_id,scene_session_id) WHERE m.sender_type='assistant'
 AND COALESCE(m.event_type,'') NOT IN ('scene.start.greeting','scene.start.exposition') AND m.message_text IS NOT NULL
 AND NOT (COALESCE(m.event_type,'') IN ('media.photo.unlocked.free','media.photo.unlocked.paid','media.photo.unlocked.subscription','media.photo.unlocked.scene_pass') AND m.payload_json->>'uuid' IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM public.chat_turns t WHERE t.chat_id=m.chat_id AND t.scene_session_id=m.scene_session_id AND t.n=m.turn_no AND t.assistant_text IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM public.chat_messages newer WHERE newer.chat_id=m.chat_id AND newer.scene_session_id=m.scene_session_id AND newer.turn_no=m.turn_no
   AND newer.sender_type='assistant' AND COALESCE(newer.event_type,'') NOT IN ('scene.start.greeting','scene.start.exposition')
   AND newer.message_text IS NOT NULL AND newer.id>m.id
   AND NOT (COALESCE(newer.event_type,'') IN ('media.photo.unlocked.free','media.photo.unlocked.paid','media.photo.unlocked.subscription','media.photo.unlocked.scene_pass') AND newer.payload_json->>'uuid' IS NOT NULL))
 UNION ALL
 SELECT m.chat_id,'m:'||m.id,'assistant',m.message_text,m.source,m.scene_session_id,COALESCE(m.turn_no,0),m.created_at,NULL,NULL,NULL,NULL,NULL,
  CASE WHEN m.source='web' AND s.entry_mode IS DISTINCT FROM 'fast_scene_skip'
   THEN CASE m.event_type WHEN 'scene.start.exposition' THEN 'exposition' ELSE 'greeting' END END,NULL
 FROM public.chat_messages m JOIN history_chats h USING(chat_id,scene_session_id)
 LEFT JOIN public.chat_scene_sessions s ON s.chat_id=m.chat_id AND s.scene_session_id=m.scene_session_id
 WHERE m.sender_type='assistant' AND m.event_type IN ('scene.start.greeting','scene.start.exposition') AND m.message_text IS NOT NULL
 UNION ALL
 SELECT m.chat_id,'m:'||m.id,'assistant',COALESCE(m.message_text,''),m.source,m.scene_session_id,COALESCE(m.turn_no,0),m.created_at,
  'photo',m.payload_json->>'uuid',NULL,NULL,NULL,
  CASE WHEN m.source='web' AND m.payload_json->>'action_kind'='scene_start' THEN 'photo' END,m.payload_json->>'action_kind'
 FROM public.chat_messages m JOIN history_chats h USING(chat_id,scene_session_id) WHERE m.payload_json->>'uuid' IS NOT NULL
 AND (m.event_type IN ('media.photo.unlocked.free','media.photo.unlocked.paid','media.photo.unlocked.subscription','media.photo.unlocked.scene_pass')
   OR (m.event_type='media.photo.viewed.nav' AND m.source='web' AND m.payload_json->>'action_kind'='scene_start'))
 UNION ALL
 SELECT d.chat_id,'v:'||d.delivery_id,'assistant','',d.source,d.scene_session_id,
  COALESCE((SELECT m.turn_no FROM public.chat_messages m WHERE m.chat_id=d.chat_id AND m.payload_json->>'panel_message_id'=d.photo_message_id::text ORDER BY m.id DESC LIMIT 1),
   (SELECT o.turn_no FROM app_private.web_media_offers o WHERE o.chat_id=d.chat_id AND o.panel_id=d.photo_message_id LIMIT 1),0),
  d.delivered_at,'video',d.video_id::text,d.delivery_id::text,NULL,NULL,NULL,NULL
 FROM app_private.video_deliveries d JOIN history_chats h USING(chat_id,scene_session_id)
 WHERE d.status='delivered' AND d.delivered_at IS NOT NULL
  AND (d.source='telegram' OR d.requested_photo_uuid IS NULL OR NOT EXISTS (
    SELECT 1 FROM app_private.web_media_offers panel
    JOIN public.chat_messages anchor ON anchor.chat_id=panel.chat_id AND anchor.scene_session_id=panel.scene_session_id
     AND anchor.payload_json->>'uuid'=panel.media_id::text AND anchor.payload_json->>'panel_message_id'=panel.panel_id::text
     AND anchor.event_type IN ('media.photo.unlocked.free','media.photo.unlocked.paid','media.photo.unlocked.subscription','media.photo.unlocked.scene_pass')
    WHERE panel.user_id=d.user_id AND panel.chat_id=d.chat_id AND panel.scene_session_id=d.scene_session_id AND panel.panel_id=d.photo_message_id
  ))
)`;

/** For a single chat, the two bindings come from its authorized row. */
export const WEB_OWNED_HISTORY_CTE = `WITH history_chats AS (SELECT $1::bigint AS chat_id,$2::text AS scene_session_id), ${WEB_HISTORY_CTE}`;

type HistoryRow = Record<string, any>;
function historyTimestamp(value:unknown):string {
 const raw=value instanceof Date?value.toISOString():String(value);
 const normalized=new Date(raw).toISOString();
 const fraction=/[T ]\d{2}:\d{2}:\d{2}\.(\d{1,6})/u.exec(raw)?.[1]??'000';
 // Fixed-width UTC text also preserves chronology in clients sorting ISO strings.
 return normalized.replace(/\.\d{3}Z$/u,'.'+fraction.padEnd(6,'0')+'Z');
}
export function mapHistoryMessage(row: HistoryRow): WebMessage {
 return {
  id:row.id,role:row.role,text:row.text??'',source:row.source,
  scene_session_id:row.scene_session_id,turn_no:Number(row.turn_no),
  created_at:historyTimestamp(row.created_text??row.created_at),
  ...(row.opening_part?{opening_part:row.opening_part}:{}),
  ...(row.media_kind?{media_kind:row.media_kind,media_id:row.media_id}:{}),
  ...(row.video_delivery_id?{video_delivery_id:row.video_delivery_id}:{}),
  ...(row.client_message_id?{client_message_id:row.client_message_id}:{}),
  ...(row.media_kind==='photo'?{photo_url:row.photo_url??null}:{}),
 };
}

export function decodeHistoryCursor(before?:string):[string,string]|null {
 if(!before)return null;
 try {
  const value:unknown=JSON.parse(Buffer.from(before,'base64url').toString('utf8'));
  if(!Array.isArray(value)||value.length!==3||value[0]!==2
   ||typeof value[1]!=='string'||value[1].length>64||!Number.isFinite(Date.parse(value[1]))
   ||typeof value[2]!=='string'||!(/^(?:[mut]:\d{1,19}|v:[0-9a-f-]{36})$/u.test(value[2])))throw 0;
  return [value[1],value[2]];
 } catch {throw new WebError(400,'invalid_history_cursor');}
}

export function encodeHistoryCursor(row:HistoryRow):string {
 // Preserve PostgreSQL microseconds in the cursor; Date.toISOString truncates them.
 return Buffer.from(JSON.stringify([2,row.created_text,row.id])).toString('base64url');
}

export function iso(value: unknown): string | null { return value == null ? null : value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString(); }
