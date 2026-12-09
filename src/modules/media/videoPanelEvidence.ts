import {normalizePositiveInteger,parseJsonObject} from '../../mediaCommerce/utils.js';
import type {MediaCommerceDecisionRequest} from '../../mediaCommerce/requestSchema.js';

// Only the original Telegram callback can attest the currently displayed media.
// The normalized routing fields alone also exist on internal recovery requests.
export function visibleVideoNavigation(input: MediaCommerceDecisionRequest, chat: number, panel: number) {
  const query=parseJsonObject(parseJsonObject(input.raw_update)?.callback_query);
  const message=parseJsonObject(query?.message);
  const video=parseJsonObject(message?.video);
  const sender=normalizePositiveInteger(parseJsonObject(query?.from)?.id);
  const destination=parseJsonObject(message?.chat);
  if (input.source==='web' || !query || typeof query.id!=='string' || !query.id || typeof query.data!=='string' || query.data!==input.callback_data ||
      !sender || !message || destination?.type!=='private' || normalizePositiveInteger(destination.id)!==sender ||
      normalizePositiveInteger(message.message_id)!==panel || !video || typeof video.file_id!=='string' || !video.file_id ||
      input.chat_id!==chat || input.telegram_chat_id!==sender ||
      (input.source_user_id!=null && input.source_user_id!==sender) ||
      (input.inbound_message_id!=null && input.inbound_message_id!==panel)) return null;
  const keyboard=parseJsonObject(message.reply_markup)?.inline_keyboard;
  if (!Array.isArray(keyboard)) return null;
  for (const row of keyboard) {
    if (!Array.isArray(row) || row.length!==3) continue;
    const buttons=row.map(button=>parseJsonObject(button));
    if (buttons[0]?.text!=='‹' || buttons[2]?.text!=='›' || !buttons.some(button=>button?.callback_data===query.data)) continue;
    const center=buttons[1];
    if (typeof center?.text==='string' && /^\d+\/\d+$/.test(center.text) && typeof center.callback_data==='string') {
      return {sender,pressed:query.data,center:center.callback_data};
    }
  }
  return null;
}
