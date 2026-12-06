import type { sql } from '../../db.js';
import { config } from '../../config.js';
import { verifiedMethods, type WebIdentity } from '../accounts/verifiedIdentity.js';
import { WebError } from '../../web/types.js';

export async function registrationReward(query:typeof sql,userId:string,identity:WebIdentity) {
  if (!config.webCredits.enabled || !config.webCredits.registrationReward || !verifiedMethods(identity).length) return;
  await query.begin(async tx=>{
    await tx.unsafe('SELECT user_id FROM public.users WHERE user_id=$1 FOR UPDATE',[userId]);
    const bound=await tx.unsafe("SELECT 1 FROM public.user_identities WHERE provider='supabase' AND external_id=$1 AND user_id=$2",[identity.auth_user_id,userId]);
    if (!bound.length) throw new WebError(409,'credit_account_conflict');
    await tx.unsafe('SELECT app_private.credit_registration($1::varchar,$2::text,$3::integer)',[userId,identity.auth_user_id,config.webCredits.registrationReward]);
  });
}
