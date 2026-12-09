import type { AbTestContext } from "./modules/experiments/abTesting.js";

export type { AbTestAssignment, AbTestContext } from "./modules/experiments/abTesting.js";

export type MediaCommerceRoute =
  | "prepare_offer"
  | "finalize_offer"
  | "feature_offer"
  | "callback"
  | "pre_checkout"
  | "payment_success"
  | "subscription_offer"
  | "finalize_photo_event"
  | "finalize_subscription_offer"
  | "noop";

export type MediaCommerceOperation =
  | "video_ui_ready"
  | "video_panel_media_ready"
  | "video_delivery_required"
  | "video_delivery_claimed"
  | "video_delivery_stored"
  | "video_pass_activated"
  | "video_payment_review_required"
  | "prepare_offer_none"
  | "prepare_offer_callback"
  | "prepare_offer_ready"
  | "finalized_panel"
  | "edit_photo"
  | "answer_precheckout"
  | "subscription_activated"
  | "scene_access_activated"
  | "feature_offer_required"
  | "feature_payment_options_revealed"
  | "feature_fulfillment_required"
  | "subscription_offer_ready"
  | "subscription_offer_finalized"
  | "photo_event_stored"
  | "noop";

export type MediaSubscriptionOfferReason =
  | "subscription_command"
  | "daily_turn_limit";

export type PaymentSource = "stars" | "sbp";
export type PaymentCurrency = "XTR" | "RUB";
export type TelegramMessageKind = "text" | "caption";

export interface PaymentUiCopy {
  fast_scene_skip_hint: string;
  scene_unlock_hint: string;
  pay_with_stars_button: string;
  pay_with_sbp_button: string;
  stars_payment_button: string;
  sbp_payment_button: string;
  subscription_stars_plan_button: string;
  subscription_sbp_plan_button: string;
}

export interface MediaPaymentOption {
  token: string;
  source: PaymentSource;
  amount: number;
  currency: PaymentCurrency;
  checkout_url: string;
  external_payment_id?: string | null;
  sku: string | null;
  action_kind?: string | null;
  payment_kind?: "photo" | "subscription" | "feature" | null;
  feature_key?: string | null;
  scene_session_id?: string | null;
  sort_order?: number | null;
  subscription_days?: number | null;
  subscription_tier?: "base" | "full" | null;
  subscription_change?: "upgrade" | "renew" | null;
  upgrade_base_sku?: string | null;
  upgrade_discount_percent?: number | null;
  original_amount?: number | null;
  discount_percent?: number;
  promo_key?: string | null;
  title: string;
  description: string;
  label: string;
  button_text: string;
}

export interface MediaOfferItem {
  sku: string | null;
  action_kind?: string | null;
  payment_kind?: "photo" | "subscription" | "feature" | null;
  feature_key?: string | null;
  scene_session_id?: string | null;
  sort_order?: number | null;
  subscription_days?: number | null;
  subscription_tier?: "base" | "full" | null;
  subscription_change?: "upgrade" | "renew" | null;
  upgrade_base_sku?: string | null;
  upgrade_discount_percent?: number | null;
  promo_key?: string | null;
  title: string;
  description: string;
  label: string;
  payment_options: MediaPaymentOption[];
}

export interface InteractionTokenRow {
  token: string;
  kind: string;
  chat_id: number;
  scene_session_id: string | null;
  turn_no: number | null;
  payload_json: Record<string, unknown>;
  status: string;
  action_kind: string | null;
  expires_at: string | null;
}

export interface InvoiceTokenPayload extends Record<string, unknown> {
  action_kind?: string | null;
  feature_key?: string | null;
  chat_id?: number | null;
  scene_session_id?: string | null;
  turn_no?: number | null;
  scene_turn_no?: number | null;
  character_i?: number | null;
  scene_mode?: string | null;
  media_signature?: string | null;
  photo_sku?: string | null;
  target_message_id?: number | null;
  current_uuid?: string | null;
  base_price_xtr?: number | null;
  requested_action?: string | null;
  panel_text?: string | null;
  panel_entities_json?: unknown;
  subscription_days?: number | null;
  subscription_sku?: string | null;
  subscription_offer_reason?: MediaSubscriptionOfferReason | null;
  turn_limit?: number | null;
  turns_today?: number | null;
  turn_limit_reset_text?: string | null;
  idempotency_key?: string | null;
  original_amount_xtr?: number | null;
  original_amount_rub?: number | null;
  promo_key?: string | null;
  action_button_text?: string | null;
  ab_test?: AbTestContext | null;
}

export type CommerceSurface = 'photo'|'daily_photos'|'subscription'|'daily_messages';
export type TelegramCreditPayment = {source:'crd'; currency:'CRD'; amount:number; original_amount?:number|null; callback_data:string};
export type TelegramCreditUi = {balance?:number; topup_url?:string; command?:boolean; catalog_currency?:'stars'|'crd';
  catalog_toggles?:Partial<Record<'stars'|'crd',string>>; insufficient_callback_data?:string; insufficient_sku?:string};
export type CommerceProduct = {
  credit_payment?: TelegramCreditPayment;
  feature_key:string; sku:string; purchase_variant?:string; duration_days?:number; valid_until?:string|null;
  subscription_tier?:'base'|'full'; subscription_change?:'upgrade'; upgrade_base_sku?:string;
  upgrade_discount_percent?:number; promo_key?:string|null;
  prices?: Array<Pick<MediaPaymentOption, 'source'|'amount'|'currency'|'original_amount'|'discount_percent'>>;
  gift_available?: boolean;
label_key:string; label?:string; amount:number; original_amount?:number|null; currency:'XTR'|'RUB'|'CRD'; callback_data?:string; title:string; description:string;};
export type CommerceUi = {
  web_continuation?:{url:string;button_text:string;text:string};
  surface:CommerceSurface; step:'root'|'scene'|'video'|'payment'; products:CommerceProduct[]; actions:{video?:string;scene?:string;subscriptions?:string;back?:string;bonus_scene?:string;bonus_photo?:string};
  payment_options?:MediaPaymentOption[];
  payment_origin_step?:'scene'|'video';
  return_context:{message_id:number|null;kind:'photo'|'subscription';text?:string|null;entities?:unknown[];
    reply_markup?:unknown;allowed_callback_data?:string[];allowed_urls?:string[]};
};
export type CommerceCapabilitiesV1 = {
  version:1;
  context:{origin:string|null;kind:'photo'|'subscription'|'daily_messages';scene_session_id:string|null;
    message_id:number|null;current_uuid:string|null;media_signature:string|null};
  controls:{refresh?:string;photo?:{intent:'get'|'more';callback_data:string};photo_prev?:string;photo_next?:string;
    video_request?:string;subscriptions?:string;bonus_scene?:string;bonus_photo?:string};
  products:Array<CommerceProduct&{purchase_context?:'access_only'|'access_and_video';payment_options?:MediaPaymentOption[]}>;
  selected_purchase?:{feature_key:string;sku:string;purchase_variant?:string;
    purchase_context?:'access_only'|'access_and_video';payment_options:MediaPaymentOption[]};
  /** Already open in CHAT/VIDEO when PHOTO is opened on the same message. */
  retained_feature_purchase?: CommerceCapabilitiesV1['selected_purchase'];
  /** PHOTO options on the current product were open on this same message. */
  photo_checkout_open?: true;
};

export interface MediaCommerceDecisionResponse {
  subscription_offer_id?: string;
  subscription_credit_tokens?: string[];
  credit_payment?: TelegramCreditPayment;
  telegram_credit_ui?: TelegramCreditUi;
  telegram_credit_receipt?: { purchase_id: string; lease: string };
  commerce_ui?:CommerceUi;
  commerce_capabilities?:CommerceCapabilitiesV1;
  commerce_capabilities_version?:1;
  ui_origin?:string|null;
  ui_intent?:'chat'|'video'|null;
  language?: string;
  ux_copy?: unknown;
  video?: import('./modules/media/videoRepository.js').VideoUi;
  video_panel_reconcile?: boolean;
  video_control_tokens?: string[];
  video_keep_tokens?: string[];
  video_payment_urls?: string[];
  delivery_id?: string;
  claim_token?: string;
  eligible_at?: string;
  video_url?: string;
  requested_photo_uuid?: string | null;
  source_photo_uuid?: string | null;
  source_photo_bucket_name?: string | null;
  source_photo_storage_path?: string | null;
  source_photo_url?: string | null;
  source_photo_reveal_at?: string | null;
  same_photo?: boolean | null;
  needs_source_photo_reveal?: boolean | null;
  panel_caption?: string | null;
  panel_caption_entities?: unknown[] | null;
  video_panel_requested_callback_data?: string | null;
  video_panel_source_callback_data?: string | null;
  video_panel_video_callback_data?: string | null;
  panel_navigation_row?: Array<{text: string; callback_data: string}>;
  panel_navigation_tokens?: string[];
  panel_media_kind?: 'photo'|'video';
  panel_media_url?: string | null;
  panel_media_uuid?: string | null;
  delivered?: boolean;
  delivery_success?: boolean;
  reply_markup?: unknown;
  subscription_tier?: 'base'|'full';
  route: MediaCommerceRoute;
  operation: MediaCommerceOperation;
  interaction_mode: string | null;
  event_type: string | null;
  chat_id: number | null;
  telegram_chat_id?: number | null;
  scene_session_id?: string | null;
  turn_no?: number | null;
  scene_turn_no?: number | null;
  character_i?: number | null;
  scene_mode?: string | null;
  media_signature?: string | null;
  photo_sku?: string | null;
  base_price_xtr?: number | null;
  price_required?: number | null;
  free_photos_today?: number;
  daily_photo_limit?: number;
  photo_dispatch_by?: string;
  has_media_offer?: boolean;
  token_rows?: InteractionTokenRow[];
  token_rows_prepared?: number | null;
  token_rows_inserted?: number | null;
  invoice_kind?: "photo" | "subscription" | "feature" | null;
  invoice_sku?: string | null;
  invoice_amount?: number | null;
  original_invoice_amount?: number | null;
  promo_key?: string | null;
  invoice_title?: string | null;
  invoice_description?: string | null;
  invoice_label?: string | null;
  invoice_button_text?: string | null;
  invoice_payload_json?: InvoiceTokenPayload | null;
  invoice_token?: string | null;
  invoice_link?: string | null;
  payment_source?: PaymentSource | null;
  payment_amount?: number | null;
  payment_currency?: string | null;
  checkout_url?: string | null;
  external_payment_id?: string | null;
  payment_options?: MediaPaymentOption[];
  callback_valid?: boolean;
  callback_answer_text?: string;
  callback_show_alert?: boolean;
  callback_query_id?: string | null;
  precheckout_ok?: boolean;
  precheckout_error?: string | null;
  target_message_id?: number | null;
  current_uuid?: string | null;
  photo_url?: string | null;
  selected_uuid?: string | null;
  caption_text?: string | null;
  caption_entities_json?: unknown;
  log_event_type?: string | null;
  access_mode?: string | null;
  action_kind?: string | null;
  log_price_xtr?: number | null;
  fulfillment_invoice_token?: string | null;
  payment_kind?: "photo" | "subscription" | "feature" | null;
  payment_token?: string | null;
  feature_key?: string | null;
  subscription_sku?: string | null;
  subscription_days?: number | null;
  subscription_active?: boolean;
  subscription_until?: string | null;
  active_scene_session_id?: string | null;
  scene_access_active?: boolean;
  subscription_offer_reason?: MediaSubscriptionOfferReason | null;
  turn_limit?: number | null;
  turns_today?: number | null;
  turn_limit_reset_text?: string | null;
  text?: string | null;
  free_balance_text?: string | null;
  message_kind?: TelegramMessageKind | null;
  current_reply_markup?: unknown;
  feature_payment_hint_text?: string | null;
  selected_payment_source?: PaymentSource | null;
  payment_source_toggle_tokens?: Partial<Record<PaymentSource, string>> | null;
  payment_ui?: PaymentUiCopy | null;
  offer_message_id?: number | null;
  offer_sent?: boolean;
  offer_reused?: boolean;
  ab_test?: AbTestContext | null;
  scene_unlock_offer_item?: MediaOfferItem | null;
  subscription_offer_items?: MediaOfferItem[];
  subscription_invoice_tokens?: string[] | null;
  stored_count?: number | null;
  invoice_rows_updated?: number | null;
  inserted_count?: number | null;
  reason?: string | null;
  source?: string | null;
  update_id?: number | null;
  idempotency_key?: string | null;
  callback_data?: string | null;
  inbound_message_id?: number | null;
  invoice_payload?: string | null;
  pre_checkout_query_id?: string | null;
  telegram_payment_charge_id?: string | null;
  provider_payment_charge_id?: string | null;
  payment_total_amount?: number | null;
  panel_message_id?: number | null;
  panel_text?: string | null;
  panel_entities_json?: unknown[] | null;
}

export interface MediaOfferStats {
  chat_id: number;
  scene_session_id: string | null;
  turn_no: number | null;
  scene_turn_no: number | null;
  media_signature: string | null;
  base_price_xtr: number;
  should_offer: boolean;
  subscription_active: boolean;
  subscription_sku: string | null;
  subscription_until: string | null;
  delivered_in_scene: number;
  free_photos_today?: number;
  pending_free_photos?: number;
  total_available: number;
  unseen_available: number;
  existing_panel_message_id: number | null;
  scene_access_active: boolean;
}

export interface FreeCredits {
  chat_id: number | null;
  active_scene_session_id: string | null;
  free_fast_scene_skips: number;
  free_scene_unlocks: number;
  free_photo_unlocks?: number;
  free_video_unlocks?: number;
  free_video_passes?: number;
}

export interface LoadedCallbackToken {
  fulfilled_daily_photo_panel?: number;
  requested_token: string | null;
  token: string | null;
  kind: string | null;
  chat_id: number | null;
  scene_session_id: string | null;
  turn_no: number | null;
  payload_json: Record<string, unknown> | null;
  status: string | null;
  action_kind: string | null;
  expires_at: string | null;
  found: boolean;
}

export interface FreeActionRedeemResult {
  token: string | null;
  chat_id: number | null;
  scene_session_id: string | null;
  turn_no: number | null;
  payload_json: Record<string, unknown> | null;
  action_kind: string | null;
  status: string | null;
  redeemed: boolean;
  already_consumed: boolean;
  already_fulfilled: boolean;
  remaining_credits: number | null;
  reason: string | null;
}

export interface MediaUnlockedItem {
  uuid: string;
  photo_url: string;
  sort_order: number;
  first_unlocked_at?: string | null;
}

export interface MediaContext {
  chat_id: number;
  scene_session_id: string | null;
  turn_no: number | null;
  scene_turn_no: number | null;
  media_signature: string | null;
  current_uuid: string | null;
  target_message_id: number | null;
  base_price_xtr: number;
  photo_sku?: string | null;
  action_kind: string | null;
  requested_action: string | null;
  invoice_token: string | null;
  force_deliver_after_payment: boolean;
  paid_access_mode: string | null;
  callback_valid: boolean;
  panel_text: string | null;
  panel_entities_json: unknown[] | null;
  subscription_active: boolean;
  subscription_sku: string | null;
  subscription_until: string | null;
  scene_access_active: boolean;
  delivered_in_scene: number;
  free_photos_today?: number;
  pending_free_photos?: number;
  total_available: number;
  unseen_available: number;
  panel_unlocked_count?: number | null;
  unlocked_items_json: unknown;
  next_unseen_json: unknown;
}

export interface StoredInvoiceToken {
  merged_base_invoice?: boolean;
  token: string;
  kind: string;
  chat_id: number;
  scene_session_id: string | null;
  turn_no: number | null;
  scene_turn_no: number | null;
  payload_json: Record<string, unknown>;
  sku: string | null;
  payment_source?: PaymentSource | null;
  amount?: number | null;
  currency?: PaymentCurrency | null;
  checkout_url?: string | null;
  external_payment_id?: string | null;
  amount_xtr: number | null;
  telegram_invoice_payload: string | null;
  expires_at: string | null;
  telegram_invoice_message_id: number | null;
  invoice_link: string | null;
  stored: boolean;
  invoice_title: string;
  invoice_description: string;
  invoice_label: string;
  invoice_button_text: string;
  status?: string | null;
  action_kind?: string | null;
  failure_reason?: string | null;
}

export interface LoadedInvoiceToken {
  merged_base_invoice?: boolean;
  requested_token: string | null;
  token: string | null;
  kind: string | null;
  chat_id: number | null;
  scene_session_id: string | null;
  turn_no: number | null;
  payload_json: Record<string, unknown> | null;
  status: string | null;
  action_kind: string | null;
  failure_reason?: string | null;
  sku: string | null;
  payment_source?: PaymentSource | null;
  amount?: number | null;
  currency?: PaymentCurrency | null;
  checkout_url?: string | null;
  external_payment_id?: string | null;
  amount_xtr: number | null;
  expires_at: string | null;
  telegram_invoice_message_id?: number | null;
  found: boolean;
}

export interface PaidInvoiceToken {
  failure_reason?: string | null;
  token: string;
  kind: string | null;
  chat_id: number;
  scene_session_id: string | null;
  turn_no: number | null;
  payload_json: Record<string, unknown> | null;
  status: string;
  action_kind: string | null;
  sku: string | null;
  payment_source?: PaymentSource | 'credits' | null;
  amount?: number | null;
  currency?: PaymentCurrency | 'CRD' | null;
  checkout_url?: string | null;
  external_payment_id?: string | null;
  amount_xtr: number | null;
  telegram_invoice_message_id: number | null;
}

export interface MediaFinalizeResult {
  chat_id: number | null;
  n: number | null;
  scene_session_id: string | null;
  scene_turn_no: number | null;
  media_signature: string | null;
  price_required: number | null;
  panel_message_id: number | null;
  stored_count: number;
  invoice_rows_updated: number;
}
