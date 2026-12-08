export type SceneMode = 'fast' | 'roleplay';
export type WebAction = 'scene_start' | 'message' | 'reset';
import type { AuthMethod, WebIdentity } from '../modules/accounts/verifiedIdentity.js';
import type { MessageQuota } from '../modules/access/messageQuota.js';
export type { AuthMethod, WebIdentity, MessageQuota };
export type AccountMergeNotice = { merge_id: string; previous_user_id: string; selected_chat_id: string | null };
export type ContentView = { view_id: string; kind: 'photo' | 'video'; content_id: string };
export type WebProfile = { user_id: string; display_name: string | null; profile_text?: string | null; language: string | null; language_confirmed_at: string | null; age_confirmed_at: string | null; terms_accepted_at: string | null; subscription_sku: string | null; subscription_until: string | null; entitlements: Record<string, unknown>; needs_language_selection: boolean; registered?:boolean; auth_methods?:AuthMethod[]; message_quota?:MessageQuota; pending_account_merge?:AccountMergeNotice|null };
export type WebChat = { chat_code: string; character_i: number; scene_mode: SceneMode | null; scene_session_id: string | null; turn_no: number; scene_turn_no: number; updated_at: string; origin?:'web'|'telegram'; last_message?:WebMessage|null; unread_count?:number; last_read_message_id?:string|null; archived_by_merge?:boolean };
export type WebChatSummary=WebChat & {last_message:WebMessage|null;unread_count:number;last_read_message_id:string|null};
export type WebCharacter = { character_i: number; name: string; age: number | null; story_title: string | null; description: string; image_url: string | null; gallery_photo_url: string | null; gallery_photos?: string[]; menu_photo_url: string | null; scene_start_exposition_text: string | null; scene_start_greeting_text: string | null; fast_mode_scene_start_exposition_text: string | null; fast_mode_scene_start_greeting_text: string | null; modes: SceneMode[]; chat_code: string | null };
export type WebOperation = { operation_id: string; event_id: string; status: string; action: WebAction; chat_code: string; client_message_id?:string; error_code?:string };
export type WebQuickReplies = {scene_session_id:string;turn_no:number;options:(string|{option_index:number;reply_text:string;next_replies?:unknown[]|null})[]};
export type WebMessage = { id: string; role: 'user' | 'assistant'; text: string; source: string; scene_session_id: string | null; turn_no: number; created_at: string; media_kind?: 'photo' | 'video'; media_id?: string; video_delivery_id?: string; photo_url?: string | null; client_message_id?: string; panel_id?:string|null; opening_part?: 'exposition' | 'photo' | 'greeting' };
export type WebPanelMedia = {media_id:string;media_kind:'photo';scene_session_id:string;panel_id:string;panel_media_id:string;anchor_message_id:string;created_at:string|null} & (
 {unlocked:true;photo_url:string|null} | {unlocked:false;sku:string;conditions:{price:{amount:string;currency:string}|null;price_required:number|null}}
);
export type WebEvent = { cursor: string; type: 'message' | 'scene' | 'operation_status' | 'quick_replies' | 'media_offer' | 'media_unlocked' | 'video_delivered'; data: Record<string, unknown>; created_at: string };
export type WebDeliveryEvent = { event_id: string; user_id: string; chat_id: number; character_i: number; scene_mode: SceneMode; source: 'web'; action: WebAction; daily_photo_limit?: number; credit_photo_policy?: true; data: { user_message?: string; client_message_id: string; entry_mode?: 'fast_scene_skip'; payment_token?: string; feature_key?: 'fast_scene_skip' } };
export class InsufficientCreditsError extends Error {
  readonly code='insufficient_credits';
  constructor(readonly required:number,readonly current:number){super('insufficient_credits');}
}
export class WebError extends Error {
  constructor(readonly statusCode: number, readonly code: string, readonly details?: MessageQuota) { super(code); }
}
export interface WebRepositoryContract {
  bootstrap(identity: WebIdentity): Promise<WebProfile>;
  acknowledgeAccountMerge(userId: string, mergeId: string): Promise<void>;
  recordContentView(userId: string, chatCode: string, view: ContentView): Promise<void>;
  resolveIdentity(authUserId: string, verifiedTelegramId?:string): Promise<string | null>;
  getMe(userId: string, identity?: WebIdentity): Promise<WebProfile>;
  updateMe(userId: string, patch: { display_name?: string; profile_text?: string; language?: string }, identity?: WebIdentity): Promise<WebProfile>;
  confirmAge(userId: string, identity?: WebIdentity): Promise<WebProfile>;
  acceptTerms(userId: string, identity?: WebIdentity): Promise<WebProfile>;
  listCharacters(userId: string): Promise<WebCharacter[]>;
  getCharacter(userId: string, characterId: number): Promise<WebCharacter>;
  listChats(userId: string): Promise<WebChat[]>;
  listChatSummaries?(userId:string):Promise<WebChatSummary[]>;
  createChat(userId: string, characterId: number, mode: SceneMode, clientId: string): Promise<{ chat: WebChat; operation: WebOperation | null }>;
  getChat(userId: string, code: string): Promise<WebChat>;
  enqueue(userId: string, code: string, action: 'message' | 'reset', clientId: string, text?: string, sceneMode?: SceneMode, identity?:WebIdentity): Promise<WebOperation>;
  history(userId: string, code: string, before?: string, limit?: number): Promise<{ messages: WebMessage[]; panel_media?:WebPanelMedia[]; scene_session_id?: string | null; next_before: string | null; event_cursor?:string; quick_replies?:WebQuickReplies|null }>;
  events(userId: string, code: string, after?: string, limit?: number, operationIds?:string[]): Promise<{ events: WebEvent[]; cursor: string; operations?:WebOperation[] }>;
  continuation(userId: string, code: string): Promise<{ offered: boolean; separator: string; messages: WebMessage[]; panel_media?:WebPanelMedia[]; chat: WebChat }>;
}
