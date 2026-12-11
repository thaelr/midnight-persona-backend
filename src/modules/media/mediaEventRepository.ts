import type { MediaFinalizeResult } from '../../mediaCommerceTypes.js';
import { sql } from '../../db.js';
import { config } from '../../config.js';
import { asJsonValue } from '../../mediaCommerceRepository/shared.js';
import type { FinalizeFreePhotoUnlockInput, QueryClient, StorePanelInput, StorePhotoEventInput } from '../../mediaCommerceRepository/shared.js';
import { MediaRepositoryContractError } from '../../mediaCommerceRepository/errors.js';

export class MediaEventRepository {
  constructor(private readonly query: QueryClient) {}

  async storePanel(input: StorePanelInput): Promise<MediaFinalizeResult> {
    const rows = await this.query<MediaFinalizeResult[]>`
      WITH finalized AS MATERIALIZED (
        SELECT * FROM public.media_store_panel(
          ${input.chat_id}::bigint,
          ${input.scene_session_id}::text,
          ${input.turn_no}::integer,
          ${input.scene_turn_no}::integer,
          ${input.media_signature}::text,
          ${input.panel_message_id}::bigint,
          ${input.price_xtr}::integer,
          ${input.invoice_token}::text,
          ${input.invoice_link}::text,
          ${input.panel_text}::text,
          ${sql.json(asJsonValue(input.panel_entities_json))}
        )
      ), bound AS (
        -- The send receipt authorizes only the posted buttons. Retried
        -- finalization never moves a button to a different message.
        UPDATE public.interaction_tokens AS t
        SET payload_json = t.payload_json || jsonb_build_object('target_message_id', f.panel_message_id)
        FROM finalized AS f
        WHERE t.token = ANY(${input.posted_offer_callback_tokens ?? []}::text[])
          AND f.panel_message_id > 0
          AND t.chat_id = f.chat_id AND t.scene_session_id = f.scene_session_id AND t.turn_no = f.n
          AND t.payload_json->>'media_signature' = f.media_signature
          AND t.kind = 'button_callback' AND t.action_kind IN ('commerce_photo_pay', 'commerce_credit_pay')
          AND t.payload_json->>'surface' IN ('photo', 'daily_photos')
          AND t.status = 'active' AND (t.expires_at IS NULL OR t.expires_at > clock_timestamp())
          AND t.payload_json->>'target_message_id' IS NULL
      )
      SELECT * FROM finalized
    `;

    const row = rows[0];
    if (!row) throw new MediaRepositoryContractError("media_store_panel");
    return row;
  }

  async storePhotoEvent(input: StorePhotoEventInput): Promise<MediaFinalizeResult> {
    const rows = await this.query<MediaFinalizeResult[]>`
      SELECT *
      FROM public.media_store_photo_event(
        ${input.chat_id}::bigint,
        ${input.scene_session_id}::text,
        ${input.turn_no}::integer,
        ${input.scene_turn_no}::integer,
        ${input.event_type}::text,
        ${input.media_signature}::text,
        ${input.uuid}::text,
        ${input.panel_message_id}::bigint,
        ${input.price_xtr}::integer,
        ${input.access_mode}::text,
        ${input.action_kind}::text,
        ${input.fulfillment_invoice_token}::text,
        ${input.next_invoice_token}::text,
        ${input.next_invoice_link}::text,
        ${input.price_required}::integer,
        ${config.DAILY_FREE_LIMITS_JSON.photos}::integer
      )
    `;

    const row = rows[0];
    if (!row) throw new MediaRepositoryContractError("media_store_photo_event");
    return row;
  }

  async finalizeFreePhotoUnlock(
    input: FinalizeFreePhotoUnlockInput,
  ): Promise<MediaFinalizeResult> {
    const rows = await this.query<MediaFinalizeResult[]>`
      SELECT *
      FROM public.media_finalize_free_photo_unlock(
        ${input.token}::text,
        ${input.chat_id}::bigint,
        ${input.scene_session_id}::text,
        ${input.turn_no}::integer,
        ${input.scene_turn_no}::integer,
        ${input.media_signature}::text,
        ${input.uuid}::text,
        ${input.panel_message_id}::bigint
      )
    `;

    const row = rows[0];
    if (!row) {
      throw new MediaRepositoryContractError("media_finalize_free_photo_unlock");
    }
    return row;
  }
}
