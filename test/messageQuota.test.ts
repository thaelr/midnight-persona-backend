import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { admitMessage, fastDailyLimit, loadChatMessageQuota, loadDailyMessageUsage, webMessageQuota } from '../src/modules/access/messageQuota.js';

const url = process.env.TEST_DATABASE_URL;

test('Fast grants three more messages after the first sex reply, bounded by 15 and 20', () => {
  for (const [at, limit] of [[null,20],[0,15],[8,15],[12,15],[13,16],[14,17],[15,18],[16,19],[17,20],[18,20],[20,20],[30,20]] as const) {
    assert.equal(fastDailyLimit(at), limit, `first reply at ${at}`);
  }
});

test('Fast uses the first sent milestone across chats and resets at Moscow midnight', {skip: !url}, async t => {
  const target = new URL(url!);
  assert.ok(['127.0.0.1','localhost'].includes(target.hostname) && target.pathname.includes('test'));
  const db = postgres(url!, {prepare: false, onnotice: () => {}});
  t.after(() => db.end());
  const rollback = new Error('roll back local fixtures');
  await assert.rejects(db.begin(async tx => {
    const [owner] = await tx`INSERT INTO public.users(display_name) VALUES('Quota fixture') RETURNING user_id`;
    const user = String(owner!.user_id);
    const [one, two] = await tx`INSERT INTO public.chat_state(user_id,character_i,source)
      VALUES(${user},1,'web'),(${user},2,'web') RETURNING chat_id`;
    const first = Number(one!.chat_id), second = Number(two!.chat_id);
    const fast = randomUUID(), skip = randomUUID(), roleplay = randomUUID();
    await tx`INSERT INTO public.chat_scene_sessions(chat_id,character_i,scene_session_id,scene_mode,entry_mode)
      VALUES(${first},1,${fast},'fast',null),(${second},2,${skip},'roleplay','fast_scene_skip'),
            (${first},1,${roleplay},'roleplay',null)`;
    await tx`UPDATE public.chat_state SET active_scene_session_id=${roleplay} WHERE chat_id=${first}`;
    await tx`UPDATE public.chat_state SET active_scene_session_id=${skip} WHERE chat_id=${second}`;
    const quota = (chat: number, at='2026-12-18 20:59:59+00') =>
      loadChatMessageQuota(tx, user, chat, 'Europe/Moscow', 10, at);
    await tx`INSERT INTO app_private.message_admissions(user_id,chat_id,source,message_key,accepted_at)
      SELECT ${user},${first},'telegram',gen_random_uuid()::text,
        '2026-12-18 20:00:00+00'::timestamptz + n * interval '1 minute'
      FROM generate_series(1,16) n`;
    await tx`INSERT INTO public.chat_turns(chat_id,scene_session_id,n,sent_at,scene_hint_out)
      VALUES (${first},${fast},1,'2026-12-17 20:59:59+00','{"distance":"sex"}'),
             (${first},${fast},2,null,'{"distance":"sex"}'),
             (${first},${roleplay},3,'2026-12-18 20:05+00','{"distance":"sex"}'),
             (${second},${skip},1,'2026-12-18 20:09+00','{"distance":"touching"}')`;
    assert.deepEqual(await quota(second), {fast:true, used:16, limit:20});
    // A prior Fast scene on the same account fixes the cap, even after a reset.
    await tx`INSERT INTO public.chat_turns(chat_id,scene_session_id,n,sent_at,scene_hint_out)
      VALUES (${first},${fast},4,'2026-12-18 20:14:30+00','{"distance":"sex"}'),
             (${second},${skip},2,'2026-12-18 20:16:30+00','{"distance":"sex"}')`;
    assert.deepEqual(await quota(first), {fast:false, used:16, limit:10});
    assert.deepEqual(await quota(second), {fast:true, used:16, limit:17});
    assert.deepEqual(await quota(second, '2026-12-18 21:00:00+00'), {fast:true, used:0, limit:20});
    // On a fresh day, no milestone permits the 20th message but never the 21st.
    await tx`DELETE FROM public.chat_turns WHERE chat_id IN (${first},${second})`;
    await tx`DELETE FROM app_private.message_admissions WHERE user_id=${user}`;
    const admit = () => admitMessage(tx, user, second, 'telegram', randomUUID(), 'Europe/Moscow', 10);
    for (let n=1; n<=20; n++) assert.equal((await admit()).allowed, true);
    assert.equal((await admit()).allowed, false);
    // An early milestone still guarantees the first 15 messages.
    await tx`DELETE FROM app_private.message_admissions WHERE user_id=${user}`;
    await tx`INSERT INTO public.chat_turns(chat_id,scene_session_id,n,sent_at,scene_hint_out)
      VALUES (${second},${skip},1,clock_timestamp(),'{"distance":"sex"}')`;
    for (let n=1; n<=15; n++) assert.equal((await admit()).allowed, true);
    assert.equal((await admit()).allowed, false);
    throw rollback;
  }), error => error === rollback);
});

test('registration is offered only if it can increase the remaining free Web quota',()=>{
  const guest={auth_user_id:randomUUID(),is_anonymous:true,display_name:null,locale:null};
  assert.deepEqual(webMessageQuota(guest,10,{messages:10}),{used:10,limit:10,registered_limit:10,registration_available:false});
  assert.deepEqual(webMessageQuota(guest,21,{messages:10,registered_messages:20}),
    {used:21,limit:10,registered_limit:20,registration_available:false});
});

test('daily message admission is shared, durable and atomic across channels', { skip: !url }, async () => {
  const target = new URL(url!);
  assert.ok(['127.0.0.1', 'localhost'].includes(target.hostname) && target.pathname.includes('test'), 'Dedicated local test database required');
  const db = postgres(url!, { max: 6, prepare: false, onnotice: () => {} });
  const [user] = await db`INSERT INTO public.users(display_name) VALUES('Neutral quota fixture') RETURNING user_id`;
  const chats = await db`INSERT INTO public.chat_state(user_id,character_i,source,selected_character_i)
    VALUES(${user!.user_id},1,'web',1),(${user!.user_id},2,'web',2) RETURNING chat_id`;
  const userId = String(user!.user_id), first = Number(chats[0]!.chat_id), second = Number(chats[1]!.chat_id);
  const key = () => randomUUID();
  const admit = (chat: number, source: 'telegram' | 'web', id: string, limit: number) =>
    db.begin(tx => admitMessage(tx, userId, chat, source, id, 'Europe/Moscow', limit));
  try {
    const ids = [key(), key(), key()];
    for (const id of ids) assert.equal((await admit(first, 'telegram', id, 3)).allowed, true);
    assert.equal(await loadDailyMessageUsage(db, userId, 'Europe/Moscow'), 3);
    assert.equal((await db`SELECT count(*)::int AS n FROM public.chat_turns WHERE chat_id=${first}`)[0]!.n, 0);
    assert.equal((await admit(second, 'web', key(), 3)).allowed, false);
    assert.equal((await admit(first, 'telegram', ids[0]!, 3)).allowed, true);
    assert.equal(await loadDailyMessageUsage(db, userId, 'Europe/Moscow'), 3);

    // Receipt is not charged again on a different business day, even at cap=0.
    await db`UPDATE app_private.message_admissions SET accepted_at=now()-interval '2 days' WHERE user_id=${userId}`;
    assert.equal((await admit(first, 'telegram', ids[0]!, 0)).allowed, true);
    assert.equal(await loadDailyMessageUsage(db, userId, 'Europe/Moscow'), 0);

    const competing = await Promise.all([
      admit(first, 'telegram', key(), 1),
      admit(second, 'web', key(), 1),
    ]);
    assert.equal(competing.filter(result => result.allowed).length, 1);
    assert.equal(await loadDailyMessageUsage(db, userId, 'Europe/Moscow'), 1);

    // A failed enqueue must roll back its receipt together with the operation.
    await assert.rejects(db.begin(async tx => {
      assert.equal((await admitMessage(tx, userId, second, 'web', key(), 'Europe/Moscow', 2)).allowed, true);
      throw new Error('synthetic enqueue rollback');
    }), /synthetic enqueue rollback/);
    assert.equal(await loadDailyMessageUsage(db, userId, 'Europe/Moscow'), 1);

    // Existing paid exemptions are unchanged; the accepted message still counts.
    await db`UPDATE public.users SET subscription_sku='neutral',subscription_until=now()+interval '1 day' WHERE user_id=${userId}`;
    assert.equal((await admit(second, 'web', key(), 1)).allowed, true);
    assert.equal(await loadDailyMessageUsage(db, userId, 'Europe/Moscow'), 2);
    await db`UPDATE public.users SET subscription_until=now()-interval '1 day' WHERE user_id=${userId}`;
    assert.equal((await admit(first, 'telegram', key(), 1)).allowed, false);

    // A purchased scene exemption belongs to that dialogue, but its accepted
    // messages still contribute to the account's shared daily usage.
    const scene=key(),token=key();
    await db`INSERT INTO public.chat_scene_sessions(chat_id,character_i,scene_session_id) VALUES(${second},2,${scene})`;
    await db`UPDATE public.chat_state SET active_scene_session_id=${scene} WHERE chat_id=${second}`;
    await db`INSERT INTO public.interaction_tokens(token,kind,chat_id,scene_session_id,status,sku,action_kind,payload_json,payment_source,currency,amount,paid_at)
      VALUES(${token},'invoice_payload',${second},${scene},'paid','neutral_scene','feature_payment',
      '{"feature_key":"scene_unlock","duration_days":7}'::jsonb,'stars','XTR',15,now())`;
    await db`SELECT public.media_activate_scene_access(${token},${second},${scene},'neutral_scene')`;
    const unlocked=await admit(second,'web',key(),1);
    assert.equal(unlocked.allowed,true);
    assert.equal(unlocked.sceneAccessActive,true);
    assert.equal(await loadDailyMessageUsage(db,userId,'Europe/Moscow'),3);
    assert.equal((await admit(first,'telegram',key(),1)).allowed,false);
  } finally {
    await db`DELETE FROM app_private.message_admissions WHERE user_id=${userId}`;
    await db`DELETE FROM public.interaction_tokens WHERE chat_id IN (${first},${second})`;
    await db`DELETE FROM public.chat_scene_sessions WHERE chat_id IN (${first},${second})`;
    await db`DELETE FROM app_private.web_events WHERE chat_id IN (${first},${second})`;
    await db`DELETE FROM app_private.web_event_counters WHERE chat_id IN (${first},${second})`;
    await db`DELETE FROM app_private.web_activity WHERE chat_id IN (${first},${second})`;
    await db`DELETE FROM public.chat_state WHERE user_id=${userId}`;
    await db`DELETE FROM public.users WHERE user_id=${userId}`;
    await db.end();
  }
});
