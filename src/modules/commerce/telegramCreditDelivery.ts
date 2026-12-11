import { randomUUID } from 'node:crypto';
import { queryRows, sql } from '../../db.js';
import type { MediaCommerceDecisionResponse, PaidInvoiceToken } from '../../mediaCommerceTypes.js';

export type TelegramCreditReference = {
  purchase_id: string; payment_token: string; chat_id: number; telegram_chat_id: number; target_message_id: number;
};

type ClaimedPurchase = {
  lease: string;
  invoice: PaidInvoiceToken;
  projection: MediaCommerceDecisionResponse | null;
};

const ownedPurchase = `p.purchase_id=$1::uuid AND p.payment_token=$2 AND p.channel='telegram'
  AND p.provider='credits' AND p.chat_id=$3 AND p.payment_token=t.token AND t.chat_id=p.chat_id
  AND t.payment_source='credits' AND t.currency='CRD'`;

// Keep the delivery lease and frozen panel on the original invoice. A new callback and
// the background sweep therefore contend for the same operation.
export class TelegramCreditDelivery {
  constructor(private readonly db = sql) {}

  async lookup(purchaseId: string): Promise<TelegramCreditReference | null> {
    const [row] = await queryRows(this.db, `SELECT p.purchase_id,p.payment_token,p.chat_id,
      t.payload_json->>'telegram_chat_id' AS telegram_chat_id,t.payload_json->>'target_message_id' AS target_message_id
      FROM app_private.web_purchases p JOIN public.interaction_tokens t ON t.token=p.payment_token AND t.chat_id=p.chat_id
      WHERE p.purchase_id=$1::uuid AND p.channel='telegram' AND p.provider='credits' AND p.status IN ('paid','fulfillment_pending')`,[purchaseId]);
    if (!row) return null;
    const chat = Number(row.chat_id), telegram = Number(row.telegram_chat_id), panel = Number(row.target_message_id);
    if (![chat,telegram,panel].every(id=>Number.isSafeInteger(id) && id>0)) throw new Error('telegram_credit_target_invalid');
    return {purchase_id:row.purchase_id,payment_token:row.payment_token,chat_id:chat,telegram_chat_id:telegram,target_message_id:panel};
  }

  async claim(ref: TelegramCreditReference): Promise<ClaimedPurchase | null> {
    const lease = randomUUID();
    const [row] = await queryRows(this.db, `UPDATE public.interaction_tokens t SET payload_json=t.payload_json ||
      jsonb_build_object('telegram_delivery_lease',$4::text,'telegram_delivery_until',now()+interval '5 minutes')
      FROM app_private.web_purchases p WHERE ` + ownedPurchase + `
      AND p.status IN ('paid','fulfillment_pending') AND p.error_code IS NULL AND p.credit_review IS NULL AND t.failure_reason IS NULL
      AND t.status IN ('paid','fulfilled') AND COALESCE((t.payload_json->>'telegram_delivery_until')::timestamptz,'-infinity')<now()
      RETURNING t.token,t.chat_id,t.scene_session_id,t.turn_no,t.action_kind,t.sku,t.status,t.payload_json,t.amount,
                t.telegram_invoice_message_id,t.payload_json->'telegram_delivery_projection' AS projection`,
      [ref.purchase_id, ref.payment_token, ref.chat_id, lease]);
    if (!row) return null;
    return {lease, projection: row.projection ?? null, invoice: {
      token: row.token, kind: 'invoice_payload', chat_id: Number(row.chat_id), scene_session_id: row.scene_session_id,
      turn_no: row.turn_no, action_kind: row.action_kind, sku: row.sku, status: row.status,
      payload_json: row.payload_json, payment_source:'credits', currency:'CRD', amount:Number(row.amount), amount_xtr:null,
      telegram_invoice_message_id: row.telegram_invoice_message_id == null ? null : Number(row.telegram_invoice_message_id),
    }};
  }

  async remember(ref: TelegramCreditReference, lease: string, response: MediaCommerceDecisionResponse) {
    // Callback query IDs are one-shot and signed media URLs are issued by the video claim step.
    const { callback_query_id, raw_update, ux_copy, ...projection } = response as MediaCommerceDecisionResponse & {raw_update?:unknown};
    const rows = await queryRows(this.db, `UPDATE public.interaction_tokens t SET payload_json=
      jsonb_set(t.payload_json,'{telegram_delivery_projection}',$5::text::jsonb)
      FROM app_private.web_purchases p WHERE ` + ownedPurchase + `
      AND t.payload_json->>'telegram_delivery_lease'=$4 RETURNING t.token`,
      [ref.purchase_id,ref.payment_token,ref.chat_id,lease,JSON.stringify(projection)]);
    if (!rows.length) throw new Error('telegram_credit_delivery_lease_lost');
  }

  async review(ref: TelegramCreditReference, lease: string, reason: string) {
    await queryRows(this.db, `UPDATE app_private.web_purchases p SET error_code=$5,updated_at=now()
      FROM public.interaction_tokens t WHERE `+ownedPurchase+`
      AND t.payload_json->>'telegram_delivery_lease'=$4 AND p.status IN ('paid','fulfillment_pending')`,
      [ref.purchase_id,ref.payment_token,ref.chat_id,lease,reason]);
  }

  async reviewSupersededPhoto(ref: TelegramCreditReference, lease: string): Promise<string | null> {
    // A confirmed panel receipt written after the debit supersedes the saved
    // edit, even if navigation eventually returns to the same photo.
    const [row] = await queryRows(this.db, `UPDATE app_private.web_purchases p
      SET error_code=CASE WHEN c.active_scene_session_id IS DISTINCT FROM t.scene_session_id
        THEN 'scene_not_active' ELSE 'telegram_photo_panel_changed' END,updated_at=now()
      FROM public.interaction_tokens t
      JOIN public.chat_state c ON c.chat_id=t.chat_id
      LEFT JOIN app_private.video_photo_panels panel ON panel.chat_id=t.chat_id AND panel.panel_id=$5::bigint
      WHERE `+ownedPurchase+`
      AND t.action_kind='photo_payment' AND t.payload_json->>'target_message_id'=$5::bigint::text
      AND t.payload_json->>'telegram_delivery_lease'=$4
      AND p.status IN ('paid','fulfillment_pending') AND p.error_code IS NULL AND p.credit_review IS NULL
      AND t.status='paid' AND t.failure_reason IS NULL
      AND (c.active_scene_session_id IS DISTINCT FROM t.scene_session_id OR panel.updated_at>t.paid_at OR EXISTS (
        SELECT 1 FROM public.chat_messages m
        WHERE m.chat_id=t.chat_id AND m.scene_session_id=t.scene_session_id AND m.source='telegram'
        AND m.event_type IN ('media.photo.viewed.nav','media.photo.unlocked.free','media.photo.unlocked.paid',
          'media.photo.unlocked.subscription','media.photo.unlocked.scene_pass')
        AND m.created_at>t.paid_at AND m.payload_json->>'panel_message_id'=$5::bigint::text
      ))
      RETURNING p.error_code`,[ref.purchase_id,ref.payment_token,ref.chat_id,lease,ref.target_message_id]);
    return row?.error_code ?? null;
  }

  async acknowledge(purchaseId: string, token: string, chatId: number, lease: string): Promise<boolean> {
    const rows = await queryRows(this.db, `UPDATE app_private.web_purchases p
      SET status='fulfilled',updated_at=now()
      FROM public.interaction_tokens t WHERE `+ownedPurchase+`
      AND t.payload_json->>'telegram_delivery_lease'=$4 AND t.status='fulfilled' AND p.error_code IS NULL AND p.credit_review IS NULL AND t.failure_reason IS NULL
      AND (t.payload_json->>'video_id' IS NULL OR EXISTS(
        SELECT 1 FROM app_private.video_deliveries d WHERE d.payment_token=t.token AND d.chat_id=p.chat_id
        AND d.source='telegram' AND d.status='delivered' AND d.telegram_message_id=d.photo_message_id))
      AND p.status IN ('paid','fulfillment_pending','fulfilled') RETURNING p.purchase_id`,[purchaseId,token,chatId,lease]);
    return rows.length === 1;
  }
}
