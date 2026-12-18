import {setMediaPlanFixture} from './support/commerceConfig.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import postgres from 'postgres';
import { installTestEnv, testTelegramRuntimeSettings } from './testEnv.js';
import { assertWebContract } from './support/webContract.js';
import { SupabaseAuthVerifier } from '../src/web/auth.js';
import { registerWebRoutes } from '../src/web/routes.js';

test('HTTP account continuity with verified Supabase responses and real PostgreSQL admissions', async t => {
  const url = process.env.TEST_DATABASE_URL!;
  assert.ok(url && new URL(url).hostname === '127.0.0.1' && new URL(url).pathname.endsWith('_test'), 'Local test database required');
  process.env.DATABASE_URL = url;
  process.env.NODE_ENV = 'test';
  process.env.DAILY_FREE_LIMITS_JSON = '{"messages":10,"registered_messages":20,"photos":3}';
  process.env.WEB_PUBLIC_ORIGIN = 'https://web.example';
  installTestEnv();
  const product = {sku:'neutral', title:'Neutral', description:'Neutral', label:'Neutral', button_text:'Neutral', amount_xtr:10};
  setMediaPlanFixture('subscriptions',[{...product,days:30}]);
  setMediaPlanFixture('photos',[{...product,sku:'fixture-photo'}]);
  setMediaPlanFixture('actions',[{...product,sku:'fixture-action',feature_key:'scene_unlock'}]);
  const [{WebRepository},{ChatAccessRepository},{MediaCommerceRepository},{AccessDecisionService},{LocalizationRepository},{LocalizationService}] = await Promise.all([
    import('../src/modules/chats/webRepository.js'), import('../src/application/chatAccessRepository.js'),
    import('../src/application/mediaCommerceRepository.js'), import('../src/application/telegramRouterDecision.js'),
    import('../src/localizationRepository.js'), import('../src/localization.js'),
  ]);
  const db = postgres(url,{max:12,prepare:false,onnotice:()=>{}});
  const repo = new WebRepository(db), media = new MediaCommerceRepository(db);
  const localization = new LocalizationService(new LocalizationRepository(db),testTelegramRuntimeSettings);
  const router = new AccessDecisionService(new ChatAccessRepository(db),localization);
  const sessions = new Map<string,Record<string,unknown>>();
  const auth = new SupabaseAuthVerifier('https://auth.example','local-test',async (input,init) => {
    assert.equal(input,'https://auth.example/auth/v1/user');
    const value = sessions.get(new Headers(init?.headers).get('Authorization') ?? '');
    return Response.json(value ?? {},{status:value ? 200 : 401});
  },1000,'custom:telegram');
  const app = Fastify();
  registerWebRoutes(app,{repository:repo,authenticator:auth,localization});
  t.after(async()=>{await app.close(); await db.end();});
  const login = (data:Record<string,unknown>) => {
    const authorization = 'Bearer '+randomUUID();
    sessions.set(authorization,data);
    return {authorization};
  };
  const guest = (id=randomUUID()) => login({id,is_anonymous:true,identities:[]});
  const telegramUser = (id:string,tg:number) => login({id,is_anonymous:false,identities:[{
    provider:'custom:telegram',user_id:id,identity_data:{iss:'https://oauth.telegram.org',custom_claims:{id:tg}},
  }]});
  type Session = ReturnType<typeof login>;
  const bootstrap = (headers:Session) => app.inject({method:'POST',url:'/web/auth/bootstrap',headers,payload:{}});
  const profile = (headers:Session) => app.inject({url:'/web/me',headers});
  const send = (headers:Session,code:string,clientId=randomUUID()) => app.inject({
    method:'POST',url:`/web/chats/${code}/messages`,headers,payload:{client_message_id:clientId,text:'A neutral question.'},
  });
  async function acceptConsents(headers:Session) {
    for (const [method,path,payload] of [
      ['PATCH','/web/me',{language:'en'}], ['POST','/web/me/confirm-age',{confirmed:true}],
      ['POST','/web/me/accept-terms',{accepted:true}],
    ] as const) assert.equal((await app.inject({method,url:path,headers,payload})).statusCode,200);
  }
  async function create(headers:Session,character_i:number) {
    const response = await app.inject({method:'POST',url:'/web/chats',headers,payload:{character_i,scene_mode:'roleplay',client_message_id:randomUUID()}});
    assert.equal(response.statusCode,202,response.body);
    return String(response.json().chat.chat_code);
  }
  await t.test('a guest upgrades in place, keeps usage, retries accepted messages, and submits across chats up to 20',async()=>{
    const authId=randomUUID(), anonymous=guest(authId);
    const original=(await bootstrap(anonymous)).json();
    assertWebContract('Profile',original);
    assert.equal(original.registered,false);
    assert.deepEqual(original.auth_methods,[]);
    await acceptConsents(anonymous);
    const [first,second]=await Promise.all([create(anonymous,1),create(anonymous,2)]);
    const [account]=await db`SELECT active_characters_jsonb FROM public.users WHERE user_id=${original.user_id}`;
    assert.deepEqual(account!.active_characters_jsonb,[1,2]);
    // Hold only this chat's activity row. Cancel our blocked enqueue at its final
    // SQL write, after the admission and operation inserts in the same transaction.
    const retryAfterFailure=randomUUID();
    await db.begin(async tx=>{
      const [locker]=await tx`SELECT pg_backend_pid() AS pid, a.chat_id FROM app_private.web_activity a
        JOIN public.chat_state c USING(chat_id) WHERE c.chat_code=${first} FOR UPDATE OF a`;
      assert.ok(locker);
      const pending=send(anonymous,first,retryAfterFailure).then(response=>response);
      let canceled=false;
      for(let attempt=0;attempt<150&&!canceled;attempt++){
        await tx`SELECT pg_stat_clear_snapshot()`;
        const [blocked]=await tx`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
          AND ${locker.pid}::int=ANY(pg_blocking_pids(pid)) AND query LIKE '%INSERT INTO app_private.web_activity%'`;
        if(blocked) canceled=(await tx`SELECT pg_cancel_backend(${blocked.pid}) AS canceled`)[0]!.canceled;
        if(!canceled) await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.ok(canceled,'enqueue reached the final activity write');
      assert.equal((await pending).statusCode,500);
    });
    assert.equal((await profile(anonymous)).json().message_quota.used,0);
    assert.equal((await db`SELECT event_id FROM app_private.web_operations WHERE client_message_id=${retryAfterFailure}`).length,0);
    const client=retryAfterFailure, accepted=await send(anonymous,first,client);
    assert.equal(accepted.statusCode,202);
    for(let i=1;i<10;i++) assert.equal((await send(anonymous,first)).statusCode,202);
    const denied=await send(anonymous,second);
    assert.equal(denied.statusCode,429);
    assert.deepEqual(denied.json(),{error:'turn_limit',details:{used:10,limit:10,registered_limit:20,registration_available:true}});
    assertWebContract('Error',denied.json());
    assert.equal((await send(anonymous,first,client)).json().event_id,accepted.json().event_id);
    const address='fixture@example.test';
    const email=login({id:authId,is_anonymous:false,email:address,email_confirmed_at:new Date().toISOString(),
      identities:[{provider:'email',user_id:authId,identity_data:{email:address}}]});
    const upgraded=(await bootstrap(email)).json();
    assert.equal(upgraded.user_id,original.user_id);
    assert.equal(upgraded.registered,true);
    assert.deepEqual(upgraded.auth_methods,['email']);
    assert.deepEqual(upgraded.message_quota,{used:10,limit:20,registered_limit:20,registration_available:false});
    const parallel=await Promise.all(Array.from({length:14},(_,i)=>send(email,i%2?first:second)));
    assert.equal(parallel.filter(r=>r.statusCode===202).length,10);
    assert.equal(parallel.filter(r=>r.statusCode===429&&r.json().details.used===20&&!r.json().details.registration_available).length,4);
    assert.equal((await send(email,first,client)).json().event_id,accepted.json().event_id);
    const [counts]=await db`SELECT count(*)::int AS n FROM app_private.web_operations o JOIN app_private.message_admissions m
      ON m.source='web' AND m.message_key=o.event_id::text AND m.chat_id=o.chat_id AND m.user_id=o.user_id WHERE o.user_id=${original.user_id}`;
    assert.equal(counts!.n,20);
    await db`UPDATE public.users SET subscription_sku='neutral',subscription_until=now()+interval '1 day' WHERE user_id=${original.user_id}`;
    assert.equal((await send(email,second)).statusCode,202);
    assert.equal((await profile(email)).json().message_quota.used,21);
  });

  await t.test('Fast shares the final free slot across Web and Telegram without promising a registration bonus',async()=>{
    const headers = guest(), owner = (await bootstrap(headers)).json().user_id;
    await acceptConsents(headers);
    const scene = randomUUID();
    const [chat] = await db`INSERT INTO public.chat_state(user_id,source,character_i,selected_character_i,active_scene_session_id)
      VALUES(${owner},'web',1,1,${scene}) RETURNING chat_id,chat_code`;
    const chatId = Number(chat!.chat_id), code = String(chat!.chat_code);
    await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i)
      VALUES(${chatId},${scene},'fast',1)`;
    assert.equal(await media.getTelegramWebContinuationUrl(chatId,owner),null);
    const access = new ChatAccessRepository(db);
    const telegram = (key = randomUUID()) => access.admitMessage(owner,chatId,key,'Europe/Moscow',10);
    for (let i=0;i<14;i++) assert.equal((await send(headers,code)).statusCode,202);
    await db`INSERT INTO public.chat_turns(chat_id,scene_session_id,n,sent_at,scene_hint_out)
      VALUES(${chatId},${scene},1,clock_timestamp(),'{"distance":"sex"}')`;
    const id = randomUUID();
    const receipt = await telegram(id);
    assert.equal(receipt.allowed,true);
    assert.equal(receipt.limit,17);
    assert.equal((await send(headers,code)).statusCode,202);
    const [webResult,telegramResult] = await Promise.all([send(headers,code),telegram()]);
    assert.equal(webResult.statusCode,telegramResult.allowed ? 429 : 202);
    const denied = await send(headers,code);
    assert.equal(denied.statusCode,429);
    assert.deepEqual(denied.json(),{error:'turn_limit',details:{used:17,limit:17,registered_limit:17,registration_available:false}});
    assertWebContract('Error',denied.json());
    assert.equal((await telegram()).allowed,false);
    assert.equal((await telegram(id)).allowed,true);
    assert.equal((await profile(headers)).json().message_quota.used,17);
    await db`UPDATE public.users SET subscription_sku='neutral',subscription_until=now()+interval '1 day' WHERE user_id=${owner}`;
    assert.equal((await telegram()).allowed,true);
  });

  for (const method of ['google','telegram'] as const) {
    await t.test(`a guest links ${method} and a new verified session reopens its original account`,async()=>{
      const id=randomUUID(), anonymous=guest(id), first=(await bootstrap(anonymous)).json();
      await acceptConsents(anonymous);
      const code=await create(anonymous,2);
      const [chat]=await db`SELECT chat_id FROM public.chat_state WHERE chat_code=${code}`;
      const scene='continuity-'+randomUUID();
      await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i)
        VALUES(${chat!.chat_id},${scene},'roleplay',2)`;
      await db`UPDATE public.chat_state SET active_scene_session_id=${scene} WHERE chat_code=${code}`;
      await db`INSERT INTO public.chat_messages(chat_id,scene_session_id,sender_type,event_type,source,message_text,turn_no,seq_in_turn)
        VALUES(${chat!.chat_id},${scene},'assistant','scene.start.greeting','web','Original neutral opening.',1,1)`;
      const key=randomUUID(), operation=await send(anonymous,code,key);
      assert.equal(operation.statusCode,202);
      const tg=randomInt(9_000_000_000,11_000_000_000);
      const verifiedSession=()=>method==='telegram' ? telegramUser(id,tg) : login({
        id,is_anonymous:false,identities:[{user_id:id,provider:'google',identity_data:{sub:'fixture-google'}}],
      });
      for (const session of [verifiedSession(),verifiedSession()]) {
        const account=(await bootstrap(session)).json();
        assert.equal(account.user_id,first.user_id);
        assert.equal(account.registered,true);
        assert.deepEqual(account.auth_methods,[method]);
        assert.deepEqual(account.message_quota,{used:1,limit:20,registered_limit:20,registration_available:false});
        assert.equal((await app.inject({url:'/web/chats/'+code,headers:session})).json().scene_session_id,scene);
        const history=(await app.inject({url:'/web/chats/'+code+'/messages',headers:session})).json();
        assert.ok(history.messages.some((message:{text:string})=>message.text==='Original neutral opening.'));
        assert.equal((await send(session,code,key)).json().event_id,operation.json().event_id);
      }
      const [links]=await db`SELECT count(*)::int AS n FROM public.user_identities
        WHERE user_id=${first.user_id} AND provider='supabase'`;
      assert.equal(links!.n,1);
    });
  }

  await t.test('Telegram admits 10, hands its active chat to first Web login, and keeps its base limit afterwards',async()=>{
    const tg=randomInt(7_000_000_000,9_000_000_000), scene='tg-'+randomUUID();
    const [owner]=await db`INSERT INTO public.users(display_name,language,language_confirmed_at,age_confirmed_at,terms_accepted_at)
      VALUES('Neutral existing owner','en',now(),now(),now()) RETURNING user_id`;
    const ownerId=String(owner!.user_id);
    await db`INSERT INTO public.user_identities(user_id,provider,external_id) VALUES(${ownerId},'telegram',${String(tg)})`;
    const [chat]=await db`INSERT INTO public.chat_state(chat_id,source,source_user_id,user_id,character_i,selected_character_i,active_scene_session_id)
      VALUES(${tg},'telegram',${tg},${ownerId},1,1,${scene}) RETURNING chat_code`;
    const code=String(chat!.chat_code);
    await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${tg},${scene},'roleplay',1)`;
    await db`INSERT INTO public.chat_messages(chat_id,sender_type,event_type,message_text,source,turn_no,seq_in_turn)
      VALUES(${tg},'assistant','scene.start.greeting','Neutral opening.','telegram',1,1)`;
    const telegramSend=(inbound:number)=>router.evaluate({
      chat_id:tg,source:'telegram',source_user_id:tg,update_id:inbound,character_i:1,scene_mode:'roleplay',route_target:null,
      event_type:'message.text.received',message_type:'text',user_message:'A neutral question.',command:null,
      inbound_message_id:inbound,callback_data:null,callback_query_id:null,pre_checkout_query_id:null,invoice_payload:null,
      telegram_payment_charge_id:null,provider_payment_charge_id:null,payment_currency:null,payment_total_amount:null,
      reachability_status:null,telegram_chat_status:null,
    });
    for(let i=1;i<=10;i++) {
      const decision=await telegramSend(i);
      assert.equal(decision.action,'run_scene_core',String(decision.reason));
    }
    const initial=await telegramSend(11);
    assert.equal(initial.subscription_offer_reason,'daily_turn_limit');
    assert.equal(initial.turns_today,10);
    assert.equal(await media.getTelegramWebContinuationUrl(tg,ownerId),'https://web.example/?entry=telegram&chat='+code);
    const otherAuth=randomUUID(), other=guest(otherAuth);
    await bootstrap(other);
    assert.equal((await app.inject({url:'/web/chats/'+code,headers:other})).statusCode,404);
    const proved=telegramUser(otherAuth,tg);
    const merged=(await bootstrap(proved)).json();
    assert.equal(merged.user_id,ownerId);
    assert.ok(merged.pending_account_merge?.merge_id);
    assert.deepEqual((await profile(proved)).json().pending_account_merge,merged.pending_account_merge);
    const unrelated=guest(); await bootstrap(unrelated);
    assert.equal((await app.inject({method:'POST',url:'/web/me/account-merge/ack',headers:unrelated,
      payload:{merge_id:merged.pending_account_merge.merge_id}})).statusCode,404);
    for (let i=0;i<2;i++) {
      const ack=await app.inject({method:'POST',url:'/web/me/account-merge/ack',headers:proved,
        payload:{merge_id:merged.pending_account_merge.merge_id}});
      assert.deepEqual(ack.json(),{acknowledged:true});
    }
    assert.equal((await bootstrap(proved)).json().pending_account_merge,null);
    const telegram=telegramUser(randomUUID(),tg);
    const first=(await bootstrap(telegram)).json();
    assert.equal(first.user_id,ownerId);
    assert.deepEqual(first.auth_methods,['telegram']);
    assert.deepEqual(first.message_quota,{used:10,limit:20,registered_limit:20,registration_available:false});
    assert.equal((await app.inject({url:'/web/chats/'+code,headers:telegram})).json().scene_session_id,scene);
    assert.equal((await send(telegram,code)).statusCode,202);
    assert.equal((await profile(telegram)).json().message_quota.used,11);
    const after=await telegramSend(12);
    assert.equal(after.subscription_offer_reason,'daily_turn_limit');
    assert.equal(after.turn_limit,10);
    assert.equal(after.turns_today,11);
    const outsider=(await profile(unrelated)).json();
    assert.equal(await media.getTelegramWebContinuationUrl(tg,outsider.user_id),null);
    await db`UPDATE public.chat_state SET is_active=false WHERE chat_id=${tg}`;
    assert.equal(await media.getTelegramWebContinuationUrl(tg,ownerId),null);
    assert.equal((await app.inject({url:'/web/chats/'+code,headers:telegram})).statusCode,404);
  });
});
