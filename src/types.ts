export type RouterDecision =
  | "allow_scene"
  | "show_subscription_status"
  | "show_subscription_offer"
  | "show_language_selector"
  | "show_terms_gate"
  | "noop";

export type RouterDomain =
  | "scene"
  | "command"
  | "interaction"
  | "reachability"
  | "noop";

export type RouterIntent =
  | "scene_message"
  | "scene_start"
  | "menu"
  | "subscription"
  | "paysupport"
  | "language"
  | "language_select"
  | "terms_accept"
  | "reward_claim"
  | "newscene_confirm"
  | "character_page"
  | "character_select"
  | "character_back"
  | "scene_mode"
  | "commerce_callback"
  | "interaction_event"
  | "reachability_update"
  | "unknown_command"
  | "noop";

export type RouterAction =
  | "run_scene_core"
  | "show_character_gallery"
  | "show_character_mode_screen"
  | "show_scene_mode_choice"
  | "show_newscene_confirm"
  | "show_subscription_status"
  | "show_subscription_offer"
  | "show_language_selector"
  | "acknowledge_language_change"
  | "show_terms_gate"
  | "send_paysupport_message"
  | "show_maintenance"
  | "handle_terms_accept"
  | "handle_reward_claim"
  | "handle_newscene_confirm"
  | "handle_character_back"
  | "handle_scene_mode"
  | "handle_commerce_interaction"
  | "update_reachability_state"
  | "ignore";

export interface AccessDecisionRequest {
  chat_id: number;
  source?: string | null;
  update_id?: number | null;
  continuation_navigation_revision?: number | null;
  source_user_id?: number | null;
  command?: string | null;
  event_type?: string | null;
  route_target?: string | null;
  message_type?: string | null;
  user_message?: string | null;
  raw_update?: unknown | null;
  inbound_message_id?: number | null;
  character_i?: number | null;
  gallery_page?: number | null;
  scene_mode?: string | null;
  callback_data?: string | null;
  callback_query_id?: string | null;
  reward_slot?: number | null;
  panel_text?: string | null;
  panel_entities_json?: unknown | null;
  pre_checkout_query_id?: string | null;
  invoice_payload?: string | null;
  telegram_payment_charge_id?: string | null;
  provider_payment_charge_id?: string | null;
  payment_currency?: string | null;
  payment_total_amount?: number | null;
  reachability_status?: string | null;
  telegram_chat_status?: string | null;
}

export interface AccessDecisionResponse {
  decision: RouterDecision;
  domain: RouterDomain;
  intent: RouterIntent;
  action: RouterAction;
  allowed?: boolean;
  chat_id: number;
  telegram_chat_id?: number | null;
  source: string;
  update_id?: number | null;
  idempotency_key?: string | null;
  source_user_id?: number | null;
  command?: string | null;
  event_type?: string | null;
  route_target?: string | null;
  message_type?: string | null;
  user_message?: string | null;
  raw_update?: unknown | null;
  inbound_message_id?: number | null;
  callback_data?: string | null;
  callback_query_id?: string | null;
  reward_slot?: number | null;
  panel_text?: string | null;
  panel_entities_json?: unknown | null;
  pre_checkout_query_id?: string | null;
  invoice_payload?: string | null;
  telegram_payment_charge_id?: string | null;
  provider_payment_charge_id?: string | null;
  payment_currency?: string | null;
  payment_total_amount?: number | null;
  reachability_status?: string | null;
  telegram_chat_status?: string | null;
  terms_accepted_at?: string | null;
  language?: string | null;
  language_options?: Array<{ locale: string; display_name: string }>;
  language_confirmed_at?: string | null;
  subscription_active?: boolean;
  subscription_sku?: string | null;
  subscription_until?: string | null;
  scene_session_id?: string | null;
  active_scene_session_id?: string | null;
  has_started_scene?: boolean | null;
  scene_turn_no?: number | null;
  scene_access_active?: boolean;
  free_fast_scene_skips?: number | null;
  free_scene_unlocks?: number | null;
  free_photo_unlocks?: number | null;
  free_video_unlocks?: number | null;
  free_video_passes?: number | null;
  turns_today?: number | null;
  turn_limit?: number | null;
  daily_photo_limit?: number;
  turn_limit_reset_text?: string | null;
  subscription_offer_reason?: "subscription_command" | "daily_turn_limit" | null;
  post_accept_intent?: "start" | "menu" | "subscription" | "paysupport" | null;
  terms_offer_url?: string | null;
  privacy_policy_url?: string | null;
  callback_answer_text?: string | null;
  newscene_action?: "yes" | "no" | null;
  expected_scene_session_id?: string | null;
  newscene_fingerprint?: string | null;
  newscene_callback_valid?: boolean | null;
  reason?: string | null;
  text?: string | null;
  parse_mode?: "HTML" | null;
  disable_web_page_preview?: boolean;
  character_i?: number | null;
  gallery_page?: number | null;
  scene_mode?: string | null;
  selected_character_i?: number | null;
  active_menu_screen?: string | null;
  active_menu_message_id?: number | null;
  navigation_revision?: number | null;
  navigation_status?: "accepted" | "duplicate" | "stale_update" | "stale_menu" | null;
  dismiss_subscription_offer_message_id?: number | null;
  ux_copy?: unknown;
}

export interface AccessContext {
  chat_id: number;
  telegram_chat_id: number;
  user_id: string | null;
  character_i: number | null;
  source: string | null;
  source_user_id: number | null;
  language: string | null;
  language_confirmed_at: string | null;
  terms_accepted_at: string | null;
  subscription_sku: string | null;
  subscription_until: string | null;
  subscription_active: boolean;
  active_scene_session_id: string | null;
  active_scene_exists: boolean;
  scene_access_active: boolean;
  video_pass_active: boolean;
  free_fast_scene_skips: number;
  free_scene_unlocks: number;
  free_photo_unlocks: number;
  free_video_unlocks?: number;
  free_video_passes?: number;
  turns_today: number;
  scene_turn_no: number;
  selected_character_i: number | null;
  active_menu_screen: string | null;
  active_menu_message_id: number | null;
}
