import type { sql } from '../../db.js';
import { WebError, type ContentView } from '../../web/types.js';
import { photoEvents } from '../access/webEntitlements.js';

export async function recordContentView(query: typeof sql, userId: string, chatCode: string, view: ContentView) {
  await query.begin(async tx => {
    const [chat] = await tx<{ chat_id: string; character_i: number }[]>`
      SELECT c.chat_id, c.character_i FROM public.chat_state c
      WHERE c.user_id=${userId} AND c.chat_code=${chatCode} AND c.character_i IS NOT NULL
        AND (c.is_active OR EXISTS (SELECT 1 FROM app_private.account_merge_archived_chats a WHERE a.chat_id=c.chat_id))
      FOR SHARE OF c`;
    if (!chat) throw new WebError(404,'chat_not_found');

    // The gallery shares acquired photos across the same owner's chats with
    // this character. A video delivery, in contrast, belongs to one chat.
    const visible = view.kind === 'photo'
      ? await tx.unsafe(`SELECT 1 FROM public.chat_messages m JOIN public.chat_state c USING(chat_id)
          WHERE c.user_id=$1 AND c.character_i=$2 AND m.payload_json->>'uuid'=$3::uuid::text
            AND (m.event_type=ANY($4::text[]) OR
              (m.chat_id=$5 AND m.source='web' AND m.event_type='media.photo.viewed.nav' AND m.payload_json->>'action_kind'='scene_start'))
          LIMIT 1`, [userId,chat.character_i,view.content_id,photoEvents,chat.chat_id])
      : await tx`SELECT 1 FROM app_private.video_deliveries WHERE delivery_id=${view.content_id}::uuid
          AND user_id=${userId} AND chat_id=${chat.chat_id} AND status='delivered'`;
    if (!visible.length) throw new WebError(404,'content_not_found');

    const [inserted] = await tx`INSERT INTO app_private.web_content_views(chat_id,view_id,kind,content_id)
      VALUES(${chat.chat_id},${view.view_id}::uuid,${view.kind},${view.content_id}::uuid)
      ON CONFLICT(chat_id,view_id) DO NOTHING RETURNING viewed_at::text`;
    if (!inserted) {
      const match = await tx`SELECT 1 FROM app_private.web_content_views WHERE chat_id=${chat.chat_id}
        AND view_id=${view.view_id}::uuid AND kind=${view.kind} AND content_id=${view.content_id}::uuid`;
      if (!match.length) throw new WebError(409,'idempotency_conflict');
      return;
    }
    await tx`INSERT INTO app_private.web_activity(chat_id,last_content_viewed_at)
      VALUES(${chat.chat_id},${inserted.viewed_at}::timestamptz)
      ON CONFLICT(chat_id) DO UPDATE SET last_content_viewed_at=GREATEST(web_activity.last_content_viewed_at,EXCLUDED.last_content_viewed_at)`;
  });
}
