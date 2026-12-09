import { activateVideoPass, activateFullSubscription } from '../access/videoEntitlements.js';
import { queryRows, sql } from '../../db.js';
import { TelegramCreditDelivery } from '../commerce/telegramCreditDelivery.js';
import type { JSONValue } from 'postgres';
import type { QueryClient } from '../../mediaCommerceRepository/shared.js';
import type { MediaPaymentOption } from '../../mediaCommerceTypes.js';

export interface VideoContextInput {
  chat_id: number; scene_session_id: string | null; character_i?: number | null;
  media_signature?: string | null; panel_message_id?: number | null;
  requested_photo_uuid?: string | null;
}
export interface VideoContext {
  video: { video_id: string; bucket_name: string; storage_path: string;
    requested_photo_uuid: string; source_photo_uuid: string; media_signature: string;
    source_photo_bucket_name: string; source_photo_storage_path: string } | null;
  full_active: boolean; video_pass_active: boolean; subscription_sku: string | null;
  subscription_until: string | null; panel_delivered: boolean; scene_active: boolean;
  current_reply_markup?: unknown; panel_media_signature?: string | null; panel_photo_uuid?: string | null;
  character_i?: number | null;
  video_control_tokens?: string[]; video_payment_urls?: string[];
  delivery?: VideoDelivery | null;
}
export interface VideoDeliveryRequest {
  request_key: string; chat_id: number; scene_session_id: string | null; video_id: string;
  photo_message_id: number | null; telegram_chat_id: number | null; source: 'telegram' | 'web';
  requested_photo_uuid?: string | null;
  media_signature?: string | null;
  panel_caption?: string | null; panel_caption_entities?: unknown[] | null;
  payment_token?: string | null;
}
export interface VideoDelivery {
  scene_session_id?: string;
  telegram_message_id?: number | null;
  delivery_id: string; status: string; eligible_at: string; video_id: string;
  photo_message_id: number | null; telegram_chat_id: number | null; source: 'telegram' | 'web';
  bucket_name: string; storage_path: string; current_reply_markup?: unknown;
  video_control_tokens?: string[]; video_payment_urls?: string[]; chat_id?: number;
  payment_token?: string | null;
  delivered_at?: string | null;
  requested_photo_uuid?: string | null; source_photo_uuid?: string | null;
  source_photo_bucket_name?: string | null; source_photo_storage_path?: string | null;
  panel_insert_after_uuid?: string | null; source_photo_reveal_at?: string | null;
  panel_caption?: string | null; panel_caption_entities?: unknown[] | null;
  same_photo?: boolean | null;
  needs_source_photo_reveal?: boolean | null;
  created_at?: string | null;
}
export interface VideoPassOfferContext {
  scene_session_id: string | null;
  user_id: string | null;
  available: boolean;
  scene_access_active: boolean;
  paid_scene_unlock_token: string | null;
  media_signature?: string | null;
  matching_video?: boolean;
  scene_access_payment_token?: string | null;
  video_pass_payment_token?: string | null;
  scene_access_valid_until?: string | null;
  video_pass_valid_until?: string | null;
  subscription_active: boolean;
  full_active: boolean;
  video_pass_active: boolean;
  free_video_unlocks: number;
  free_video_passes: number;
}
export interface VideoUi {
  pass_button_text?: string;
  pass_offer_text?: string;
  pass_menu?: boolean;
  available: boolean; consumed: boolean; animate_callback_data?: string | null;
  chat_offer_callback_data?: string | null;
  unlock_payment_options?: MediaPaymentOption[]; pass_reveal_callback_data?: string | null;
  pass_price_rub?: number | null; pass_payment_options?: MediaPaymentOption[];
  full_active?: boolean; video_pass_active?: boolean;
}

/** Commerce adjunct. Payment attempts and their snapshots remain interaction_tokens. */
export class VideoCommerceRepository {
  readonly activateVideoPass: (token: string, chatId: number) => Promise<number>;
  readonly activateFullSubscription: (token: string, chatId: number, sku: string, days: number, change: string) => Promise<number>;

  constructor(private readonly query: QueryClient = sql) {
    this.activateVideoPass = activateVideoPass.bind(null, query);
    this.activateFullSubscription = activateFullSubscription.bind(null, query);
  }
  async context(input: VideoContextInput): Promise<VideoContext> {
    const rows = await this.query<{ value: VideoContext }[]>`SELECT public.media_video_context(
      ${input.chat_id}::bigint, ${input.scene_session_id}::text, ${input.character_i ?? null}::integer,
      ${input.media_signature ?? null}::text, ${input.panel_message_id ?? null}::bigint,
      ${input.requested_photo_uuid ?? null}::text) AS value`;
    if (!rows[0]?.value) throw new Error('Video context missing');
    return {...rows[0].value,delivery:normalizeDelivery(rows[0].value.delivery ?? null)};
  }
  async passOfferContext(chatId: number, scene: string | null, channel: 'telegram' | 'web'): Promise<VideoPassOfferContext> {
    const rows = await this.query<{value: VideoPassOfferContext}[]>`SELECT public.media_video_pass_offer_context(
      ${chatId}::bigint, ${scene}::text, ${channel}::text) AS value`;
    if (!rows[0]?.value) throw new Error('VideoPass offer context missing');
    return rows[0].value;
  }
  async prepareDelivery(input: VideoDeliveryRequest): Promise<VideoDelivery | null> {
    const rows = await this.query<{ value: VideoDelivery | null }[]>`SELECT public.media_prepare_video_delivery(${this.query.json(input as unknown as JSONValue)}::jsonb) AS value`;
    return normalizeDelivery(rows[0]?.value ?? null);
  }
  async redeemFreeVideoPass(token: string, chatId: number): Promise<number> {
    const rows = await this.query<Array<{ redeemed_count: number }>>`SELECT public.media_redeem_free_video_pass(
      ${token}::text, ${chatId}::bigint) AS redeemed_count`;
    return rows[0]?.redeemed_count ?? 0;
  }
  async claimDelivery(id: string, claimToken: string): Promise<VideoDelivery | null> {
    const rows = await this.query<{ value: VideoDelivery | null }[]>`SELECT public.media_claim_video_delivery(${id}::uuid,${claimToken}::uuid) AS value`;
    return normalizeDelivery(rows[0]?.value ?? null);
  }
  /** Delivered Telegram clips of one panel, oldest first; the only extra query for panel history. */
  async listDeliveredPanelVideos(chatId: number, panelId: number): Promise<VideoDelivery[]> {
    const rows = await this.query<Array<Record<string, unknown>>>`
      SELECT delivery_id, video_id, scene_session_id, photo_message_id, telegram_chat_id,
        requested_photo_uuid, source_photo_uuid, source_photo_bucket_name, source_photo_storage_path,
        bucket_name, storage_path, panel_caption, panel_caption_entities, created_at
      FROM app_private.video_deliveries
      WHERE chat_id = ${chatId}::bigint
        AND photo_message_id = ${panelId}::bigint
        AND source = 'telegram'
        AND status = 'delivered'
        AND telegram_message_id = photo_message_id
      ORDER BY created_at, delivery_id`;
    return rows.map(row => normalizeDelivery({
      ...row, status: 'delivered', source: 'telegram',
      eligible_at: row.created_at == null ? null : String(row.created_at)
    } as unknown as VideoDelivery)).filter((delivery): delivery is VideoDelivery => delivery != null);
  }
  async getDelivery(id: string): Promise<VideoDelivery | null> {
    const rows=await this.query<{value:VideoDelivery|null}[]>`SELECT app_private.video_delivery_json(d) AS value
      FROM app_private.video_deliveries d JOIN public.chat_state c ON c.chat_id=d.chat_id AND c.user_id=d.user_id
      WHERE d.delivery_id=${id}::uuid`;
    return normalizeDelivery(rows[0]?.value??null);
  }

  async confirmVisibleCreditVideo(chatId: number, telegramId: number, panel: number, pressed: string, center: string): Promise<VideoDelivery | null> {
    return this.query.begin(async tx => {
      const [chat] = await tx<{ user_id: string }[]>`SELECT user_id FROM public.chat_state WHERE chat_id=${chatId} FOR UPDATE`;
      if (!chat) return null;
      await tx`SELECT app_private.lock_account_owner(${chat.user_id}::varchar)`;
      // The middle button is issued for this exact clip. A photo arrow can be
      // reused by subsequent clips on the same panel and cannot prove delivery alone.
      const [receipt] = await queryRows(tx, `SELECT d.delivery_id,d.claim_token,d.status,p.purchase_id,t.token,
          t.payload_json->>'telegram_delivery_lease' AS lease
        FROM public.interaction_tokens nav
        JOIN app_private.video_deliveries d ON nav.payload_json->>'delivery_id'=d.delivery_id::text AND nav.chat_id=d.chat_id
        JOIN public.interaction_tokens clicked ON clicked.token=$4 AND clicked.chat_id=d.chat_id
        JOIN public.interaction_tokens t ON t.token=d.payment_token AND t.chat_id=d.chat_id
        JOIN app_private.web_purchases p ON p.payment_token=t.token AND p.chat_id=d.chat_id
        JOIN public.chat_state c ON c.chat_id=d.chat_id
        JOIN public.user_identities actor ON actor.provider='telegram' AND actor.external_id=$2::bigint::text
          AND app_private.account_owner(actor.user_id)=app_private.account_owner(c.user_id)
        WHERE nav.token=$5 AND nav.kind='button_callback' AND nav.action_kind='video_panel_video'
          AND nav.payload_json->>'video_panel_video_callback_data'=nav.token
          AND clicked.kind='button_callback' AND clicked.action_kind IN ('photo_next','video_panel_video','video_panel_requested_photo','video_panel_source_photo')
          AND clicked.status='active' AND nav.status='active'
          AND clicked.payload_json->>'target_message_id'=$3::bigint::text AND nav.payload_json->>'target_message_id'=$3::bigint::text
          AND clicked.payload_json->>'telegram_chat_id'=$2::bigint::text AND nav.payload_json->>'telegram_chat_id'=$2::bigint::text
          AND d.chat_id=$1 AND d.telegram_chat_id=$2 AND d.photo_message_id=$3 AND d.source='telegram'
          AND nav.scene_session_id IS NOT DISTINCT FROM d.scene_session_id
          AND t.scene_session_id IS NOT DISTINCT FROM d.scene_session_id AND p.quote->>'scene_session_id' IS NOT DISTINCT FROM d.scene_session_id
          AND d.status IN ('sending','uncertain') AND d.claim_token IS NOT NULL
          AND p.channel='telegram' AND p.provider='credits' AND p.status IN ('paid','fulfillment_pending')
          AND p.credit_review IS NULL AND p.error_code IS NULL AND p.quote->>'panel_id'=$3::bigint::text
          AND p.quote->>'telegram_chat_id'=$2::bigint::text AND p.quote->>'video_id'=d.video_id::text
          AND app_private.account_owner(d.user_id)=app_private.account_owner(p.user_id)
          AND app_private.account_owner(c.user_id)=app_private.account_owner(p.user_id)
          AND t.kind='invoice_payload' AND t.payment_source='credits' AND t.currency='CRD' AND t.refunded_at IS NULL
          AND t.action_kind='feature_payment' AND t.payload_json->>'feature_key' IN ('video_unlock','video_pass')
          AND t.status IN ('paid','fulfilled') AND t.failure_reason IS NULL AND t.payload_json->>'video_id'=d.video_id::text
          AND t.payload_json->>'purchase_id'=p.purchase_id::text
        FOR UPDATE OF d,p`, [chatId,telegramId,panel,pressed,center]);
      if (!receipt) return null;
      // Reuse the original sending claim inside this transaction. No sender can
      // observe the intermediate status or claim another attempt.
      if (receipt.status==='uncertain') {
        await tx`UPDATE app_private.video_deliveries SET status='sending',error_code=NULL
          WHERE delivery_id=${receipt.delivery_id}::uuid AND claim_token=${receipt.claim_token}::uuid`;
      }
      const client = tx as unknown as QueryClient;
      const delivery = await new VideoCommerceRepository(client).completeDelivery(receipt.delivery_id,receipt.claim_token,panel);
      if (delivery?.status!=='delivered') throw new Error('credit_video_receipt_unconfirmed');
      if (receipt.lease && !await new TelegramCreditDelivery(client).acknowledge(receipt.purchase_id,receipt.token,chatId,receipt.lease)) {
        throw new Error('telegram_credit_delivery_lease_lost');
      }
      return delivery;
    });
  }
  async completeDelivery(id: string, claimToken: string, messageId: number | null): Promise<VideoDelivery | null> {
    const rows = await this.query<{ value: VideoDelivery | null }[]>`SELECT public.media_complete_video_delivery(${id}::uuid,${claimToken}::uuid,${messageId}::bigint) AS value`;
    return normalizeDelivery(rows[0]?.value ?? null);
  }
  async failDelivery(id: string, claimToken: string, error: string, retryable: boolean): Promise<VideoDelivery | null> {
    const rows = await this.query<{ value: VideoDelivery | null }[]>`SELECT public.media_fail_video_delivery(${id}::uuid,${claimToken}::uuid,${error.slice(0,500)}::text,${retryable}::boolean) AS value`;
    return normalizeDelivery(rows[0]?.value ?? null);
  }
  async storePanel(chatId: number, panelId: number, markup: unknown, signature: string | null, photoUuid: string | null): Promise<unknown> {
    const rows = await this.query<{ value: unknown }[]>`SELECT public.media_store_video_panel(${chatId}::bigint,${panelId}::bigint,${this.query.json((markup ?? {}) as JSONValue)}::jsonb,${signature}::text,${photoUuid}::text) AS value`;
    return rows[0]?.value ?? null;
  }
}

function normalizeDelivery(value: VideoDelivery | null): VideoDelivery | null {
  if (!value) return null;
  const id=(raw:unknown):number|null=>raw == null ? null : Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
  return {...value,chat_id:id(value.chat_id) ?? undefined,photo_message_id:id(value.photo_message_id),
    telegram_message_id:id(value.telegram_message_id),telegram_chat_id:id(value.telegram_chat_id)};
}
