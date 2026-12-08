import { iso } from '../../web/history.js';
import { sql } from '../../db.js';
import { config } from '../../config.js';
import { loadDailyMessageUsage, webMessageQuota } from '../access/messageQuota.js';
import { registrationReward } from '../access/creditReward.js';
import { verifiedMethods } from './verifiedIdentity.js';
import { mergeBaseOrder } from '../products/plans.js';
import { WebError, type WebIdentity, type WebProfile } from '../../web/types.js';
type DB = Pick<typeof sql, 'unsafe'>;
type Param = string | number | boolean | null;
type Row = Record<string, any>;
export async function lockWebAccount(db:DB,userId:string,write=false){
  const account=await db.unsafe<Row[]>(`SELECT user_id FROM public.users WHERE user_id=$1 FOR ${write?'UPDATE':'SHARE'}`,[userId]);
  // A separate statement after the lock sees identity adoption committed while
  // this request was waiting. An EXISTS predicate in the locking statement alone
  // could still use its earlier MVCC snapshot.
  const identity=await db.unsafe<Row[]>(`SELECT 1 FROM public.user_identities WHERE user_id=$1 AND provider='supabase' LIMIT 1`,[userId]);
  if(!account.length||!identity.length)throw new WebError(401,'account_not_found');
 }

export async function consents(db:DB,userId:string){await lockWebAccount(db,userId);const u=(await db.unsafe<Row[]>(`SELECT language_confirmed_at,age_confirmed_at,terms_accepted_at FROM public.users WHERE user_id=$1`,[userId]))[0];if(!u?.terms_accepted_at&&!u?.language_confirmed_at)throw new WebError(403,'language_selection_required');if(!u?.age_confirmed_at||!u?.terms_accepted_at)throw new WebError(403,'consent_required');}
export async function resolveIdentity(query: DB, authUserId: string, verifiedTelegramId?:string): Promise<string|null> {
  const [row] = await query.unsafe<Row[]>(`SELECT u.user_id,t.user_id AS telegram_owner
    FROM public.user_identities u LEFT JOIN public.user_identities t ON t.provider='telegram' AND t.external_id=$2
    WHERE u.provider='supabase' AND u.external_id=$1`,[authUserId, verifiedTelegramId ?? null]);
  if (!row) return null;
  if (verifiedTelegramId && row.telegram_owner !== row.user_id) {
    throw new WebError(409,row.telegram_owner ? 'telegram_identity_conflict' : 'bootstrap_required');
  }
  return row.user_id;
}

async function bootstrapOwner(query: typeof sql, authId: string, displayName: string | null, telegramId?: string): Promise<string> {
  let row:Row|undefined;
  for(let attempt=0;attempt<3;attempt++){
   row=await query.begin(async tx => {
     if (telegramId) await tx.unsafe("SELECT set_config('app_private.merge_base_order',$1,true)", [JSON.stringify(mergeBaseOrder())]);
     return (await tx.unsafe<Row[]>(`SELECT app_private.web_bootstrap_identity($1::text,$2::text,$3::text) AS result`,
       [authId,displayName,telegramId??null]))[0];
   });
   if(row?.result?.code!=='account_busy'||attempt===2)break;
   await new Promise(resolve=>setTimeout(resolve,25*(attempt+1)));
  }
  const result=row?.result;
  if(result?.status==='error'){
   const allowed=new Set(['subscription_conflict','credit_account_conflict','telegram_identity_conflict','telegram_account_conflict','identity_conflict','account_busy']);
   throw new WebError(allowed.has(result.code)?409:500,allowed.has(result.code)?result.code:'internal_error');
  }
  if(result?.status!=='linked'||typeof result.user_id!=='string')throw new WebError(500,'internal_error');
  return result.user_id;
}

export async function bootstrap(query: typeof sql, identity: WebIdentity): Promise<WebProfile> {
  const userId = await bootstrapOwner(query, identity.auth_user_id, identity.display_name, identity.verified_telegram_id);
  await registrationReward(query,userId,identity);
  return getMe(query, userId, identity);
}

export async function resolveRequestIdentity(query: typeof sql, authId: string, telegramId?: string) {
  try {
    return await resolveIdentity(query, authId, telegramId);
  } catch (error) {
    // The HTTP authenticator supplies both identities. The SQL resolver checks
    // their current owners again under lock before changing either account.
    if (!telegramId || !(error instanceof WebError) || error.code !== 'telegram_identity_conflict') throw error;
    return bootstrapOwner(query, authId, null, telegramId);
  }
}

export async function acknowledgeAccountMerge(query: DB, userId: string, mergeId: string) {
  const rows = await query.unsafe(`UPDATE app_private.account_merges
    SET acknowledged_at=COALESCE(acknowledged_at,statement_timestamp())
    WHERE merge_id=$1::uuid AND target_user_id=$2 RETURNING merge_id`,[mergeId,userId]);
  if (!rows.length) throw new WebError(404,'merge_not_found');
 }

export async function getMe(query: typeof sql, userId: string, identity?:WebIdentity): Promise<WebProfile> {
  const r=(await query.unsafe<Row[]>(`SELECT u.user_id,u.display_name,u.profile_text,u.language,u.language_confirmed_at::text,
    u.age_confirmed_at::text,u.terms_accepted_at::text,p.sku AS subscription_sku,p.expires_at::text AS subscription_until,
    u.entitlements_jsonb AS entitlements,
    (SELECT jsonb_build_object('merge_id',m.merge_id,'previous_user_id',m.source_user_id,'selected_chat_id',c.chat_code)
     FROM app_private.account_merges m LEFT JOIN public.chat_state c ON c.chat_id=m.selected_chat_id AND c.user_id=u.user_id AND c.is_active
     WHERE m.target_user_id=u.user_id AND m.acknowledged_at IS NULL
     ORDER BY m.merged_at,m.merge_id LIMIT 1) AS pending_account_merge
    FROM public.users u CROSS JOIN LATERAL app_private.subscription_plan(u,statement_timestamp()) p WHERE u.user_id=$1`,[userId]))[0];
  if(!r) throw new WebError(401,'account_not_found');
  const profile = {...r,language_confirmed_at:iso(r.language_confirmed_at),age_confirmed_at:iso(r.age_confirmed_at),terms_accepted_at:iso(r.terms_accepted_at),subscription_until:iso(r.subscription_until),needs_language_selection:r.language_confirmed_at==null&&r.terms_accepted_at==null} as WebProfile;
  if (identity) {
    profile.auth_methods = verifiedMethods(identity);
    profile.registered = profile.auth_methods.length > 0;
    const used = await loadDailyMessageUsage(query,userId,config.BUSINESS_TIME_ZONE);
    profile.message_quota = webMessageQuota(identity,used,config.DAILY_FREE_LIMITS_JSON);
  }
  return profile;
 }

export async function updateMe(query: typeof sql, userId: string, patch: {display_name?:string;profile_text?:string;language?:string}, identity?:WebIdentity) {
  await query.begin(async tx=>{await lockWebAccount(tx,userId,true);
  await tx.unsafe<Row[]>(`UPDATE public.users SET display_name=CASE WHEN $2 THEN $3 ELSE display_name END,language=CASE WHEN $4 THEN $5 ELSE language END,language_confirmed_at=CASE WHEN $4 THEN now() ELSE language_confirmed_at END,profile_text=CASE WHEN $6 THEN $7 ELSE profile_text END,updated_at=now() WHERE user_id=$1`,[userId,patch.display_name!==undefined,patch.display_name??null,patch.language!==undefined,patch.language??null,patch.profile_text!==undefined,patch.profile_text??null]);});
  return getMe(query, userId, identity);
 }

export async function confirmAge(query: typeof sql, userId: string, identity?:WebIdentity) { await query.begin(async tx=>{await lockWebAccount(tx,userId,true);await tx.unsafe<Row[]>(`SELECT app_private.confirm_user_age($1::varchar)`,[userId]);});return getMe(query, userId, identity); }

export async function acceptTerms(query: typeof sql, userId: string, identity?:WebIdentity) {
  await query.begin(async tx=>{await lockWebAccount(tx,userId,true);
  const updated=await tx.unsafe<Row[]>(`UPDATE public.users SET terms_accepted_at=COALESCE(terms_accepted_at,now()),updated_at=now() WHERE user_id=$1 AND (language_confirmed_at IS NOT NULL OR terms_accepted_at IS NOT NULL) RETURNING user_id`,[userId]);
  if(!updated.length)throw new WebError(403,'language_selection_required');});
  return getMe(query, userId, identity);
 }
