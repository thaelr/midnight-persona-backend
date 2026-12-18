import type { sql } from '../../db.js';
import { verifiedMethods, type WebIdentity } from '../accounts/verifiedIdentity.js';

type DB = Pick<typeof sql, 'unsafe'>;

type FreeMessageLimits = {messages: number; registered_messages?: number};
export type MessageQuota = {used: number; limit: number; registered_limit: number; registration_available: boolean};

export function webMessageLimit(identity: WebIdentity | undefined, limits: FreeMessageLimits): number {
  return verifiedMethods(identity).length ? limits.registered_messages ?? limits.messages : limits.messages;
}

export function webMessageQuota(identity: WebIdentity | undefined, used: number, limits: FreeMessageLimits): MessageQuota {
  const registeredLimit = limits.registered_messages ?? limits.messages;
  return {
    used, limit: webMessageLimit(identity,limits), registered_limit: registeredLimit,
    registration_available: identity?.is_anonymous === true && registeredLimit > limits.messages && used < registeredLimit,
  };
}

// Use the same business day for the account ledger and the scene milestone.
const DAILY_ADMISSIONS_SQL = `
  clock AS (SELECT COALESCE($3::timestamptz, statement_timestamp()) AS as_of),
  bounds AS (
    SELECT as_of, date_trunc('day', as_of AT TIME ZONE $2) AS local_day FROM clock
  ),
  admissions AS (
    SELECT accepted_at FROM app_private.message_admissions CROSS JOIN bounds
    WHERE COALESCE(quota_owner_user_id,user_id)=$1
      AND accepted_at >= (local_day AT TIME ZONE $2)
      AND accepted_at < ((local_day + interval '1 day') AT TIME ZONE $2)
  )`;

export async function loadDailyMessageUsage(db: DB, userId: string, timeZone: string, acceptedAt: string | null = null): Promise<number> {
  const [row] = await db.unsafe<Array<{ used: number }>>(`
    WITH ${DAILY_ADMISSIONS_SQL}
    SELECT count(*)::integer AS used FROM admissions
  `, [userId, timeZone, acceptedAt]);
  return Number(row?.used ?? 0);
}

// Match the engine's interpretation of legacy Fast skips as well as new scenes.
export const FAST_SESSION_SQL = "(s.scene_mode = 'fast' OR s.entry_mode = 'fast_scene_skip')";

export function fastDailyLimit(usedAtFirstSex: number | null): number {
  return usedAtFirstSex === null ? 20 : Math.min(20, Math.max(15, usedAtFirstSex + 3));
}

export async function loadChatMessageQuota(
  db: DB, userId: string, chatId: number, timeZone: string, baseLimit: number, acceptedAt: string | null = null,
): Promise<{used: number; limit: number; fast: boolean}> {
  // Only the active scene selects the policy. The first sent Fast milestone
  // belongs to the account for the day, even across resets and character changes.
  // Count admissions, not generated turns: the engine can batch several inputs.
  const [row] = await db.unsafe<Array<{used: number; fast: boolean; used_at_first_sex: number | null}>>(`
    WITH ${DAILY_ADMISSIONS_SQL},
    mode AS (
      SELECT EXISTS (
        SELECT 1 FROM public.chat_state c
        JOIN public.chat_scene_sessions s ON s.chat_id=c.chat_id AND s.scene_session_id=c.active_scene_session_id
        WHERE c.user_id=$1 AND c.chat_id=$4 AND ${FAST_SESSION_SQL}
      ) AS fast
    ),
    milestone AS MATERIALIZED (
      SELECT fast, CASE WHEN fast THEN (
        SELECT min(t.sent_at) FROM public.chat_state c
        JOIN public.chat_turns t ON t.chat_id=c.chat_id
        JOIN public.chat_scene_sessions s ON s.chat_id=t.chat_id AND s.scene_session_id=t.scene_session_id
        CROSS JOIN bounds
        WHERE c.user_id=$1 AND ${FAST_SESSION_SQL}
          AND t.sent_at >= (local_day AT TIME ZONE $2) AND t.sent_at <= as_of
          AND t.scene_hint_out->>'distance'='sex'
      ) END AS first_sex_at FROM mode
    )
    SELECT fast, (SELECT count(*)::int FROM admissions) AS used,
      CASE WHEN first_sex_at IS NOT NULL THEN
        (SELECT count(*)::int FROM admissions WHERE accepted_at <= first_sex_at)
      END AS used_at_first_sex
    FROM milestone
  `, [userId, timeZone, acceptedAt, chatId]);
  if (!row) throw new Error('Message quota unavailable');
  return {used: row.used, fast: row.fast, limit: row.fast ? fastDailyLimit(row.used_at_first_sex) : baseLimit};
}

// Caller supplies its current transaction: Web admission and web_operations insert
// commit together; Telegram supplies a short transaction before the existing Router.
export async function admitMessage(
  db: DB,
  userId: string,
  chatId: number,
  source: 'telegram' | 'web',
  messageKey: string,
  timeZone: string,
  baseLimit: number,
) {
  if (!messageKey) throw new Error('Message admission requires a stable ingress identifier');
  // Preserve the existing chat -> account ordering. Take the quota lock last;
  // another channel can hold a different chat lock while waiting for this user.
  const chat = await db.unsafe<Array<{telegram_account_user_id: string | null}>>(`SELECT telegram_account_user_id FROM public.chat_state WHERE chat_id=$1 AND user_id=$2 FOR SHARE`, [chatId, userId]);
  if (!chat.length) throw new Error('Message admission chat owner changed');
  await db.unsafe(`SELECT user_id FROM public.users WHERE user_id=$1 FOR SHARE`, [userId]);
  await db.unsafe(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, ['message-quota:' + userId]);
  // Separate statements after the lock use a fresh READ COMMITTED snapshot.
  const [rights] = await db.unsafe<Array<{ subscription_active: boolean; scene_access_active: boolean; accepted_at: string }>>(`
    SELECT statement_timestamp()::text AS accepted_at, COALESCE(u.subscription_until>statement_timestamp(),false) AS subscription_active,
      COALESCE((SELECT e.scene_access_active FROM app_private.scene_entitlements(c.chat_id,c.active_scene_session_id) e),false) AS scene_access_active
    FROM public.chat_state c JOIN public.users u ON u.user_id=c.user_id WHERE c.chat_id=$1 AND u.user_id=$2
  `, [chatId, userId]);
  const subscriptionActive = rights?.subscription_active === true;
  const sceneAccessActive = rights?.scene_access_active === true;
  const existing = await db.unsafe(`SELECT 1 FROM app_private.message_admissions WHERE source=$1 AND message_key=$2 AND chat_id=$3 AND COALESCE(quota_owner_user_id,user_id)=$4`, [source, messageKey, chatId, userId]);
  const {used: turnsToday, limit, fast} = await loadChatMessageQuota(db, userId, chatId, timeZone, baseLimit, rights!.accepted_at);
  const result = {turnsToday, limit, fast, subscriptionActive, sceneAccessActive};
  // A previously admitted event stays admitted after a day change or cap expiry.
  if (existing.length) return { ...result, allowed: true };
  if (chat[0]!.telegram_account_user_id) throw new Error('Message admission chat owner changed');
  if (!subscriptionActive && !sceneAccessActive && turnsToday >= limit) {
    return { ...result, allowed: false };
  }
  await db.unsafe(`INSERT INTO app_private.message_admissions(user_id,chat_id,source,message_key,accepted_at) VALUES($1,$2,$3,$4,$5::timestamptz)`, [userId, chatId, source, messageKey, rights!.accepted_at]);
  return { ...result, allowed: true, turnsToday: turnsToday + 1 };
}
