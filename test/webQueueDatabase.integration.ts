import {setMediaPlanFixture} from './support/commerceConfig.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import postgres from 'postgres';
import {installTestEnv} from './testEnv.js';

test('native Web debounce combines two messages and measures worker acknowledgement', {skip:!process.env.NATIVE_MEDIA_DEBOUNCE_URL},async t=>{
 const url=new URL(process.env.TEST_DATABASE_URL!);
 assert.equal(url.hostname,'127.0.0.1');assert.equal(url.pathname,'/mp_v31_media_native_test');
 const endpoint=new URL(process.env.NATIVE_MEDIA_DEBOUNCE_URL!);assert.equal(endpoint.hostname,'127.0.0.1');
 process.env.DATABASE_URL=url.href;installTestEnv();installQueuePlans();
 process.env.DAILY_FREE_LIMITS_JSON='{"messages":40,"registered_messages":40,"photos":3}';
 const [{WebRepository},{WebDeliveryWorker,createWebDeliveryTransport}]=await Promise.all([
  import('../src/modules/chats/webRepository.js'),import('../src/web/delivery.js')]);
 const db=postgres(url.href,{max:6,prepare:false,onnotice:()=>{}});t.after(()=>db.end());
 const repo=new WebRepository(db),ackAt=new Map<string,number>();
 const real=createWebDeliveryTransport({url:endpoint.href,secret:'local-web-fixture-secret',allowLoopbackHttp:true});
 const transport={timeoutMs:real.timeoutMs,async send(...args:Parameters<typeof real.send>){
  await real.send(...args);ackAt.set(args[0].event_id,performance.now());
 }};
 const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
 const until=async(probe:()=>Promise<boolean>,why:string)=>{
  const end=performance.now()+35_000;
  while(performance.now()<end){if(await probe())return;await sleep(20);}
  assert.fail(why);
 };
 const owner=async()=>{
  const user=(await repo.bootstrap({auth_user_id:randomUUID(),display_name:'Debounce fixture',locale:'en',is_anonymous:false})).user_id;
  await repo.updateMe(user,{language:'en'});await repo.confirmAge(user);await repo.acceptTerms(user);
  const {chat,operation}=await repo.createChat(user,1,'roleplay',randomUUID());assert.ok(operation);
  return {user,code:chat.chat_code,opening:operation.event_id};
 };
 const complete=async(id:string)=>(await db`SELECT status FROM app_private.web_operations WHERE event_id=${id}::uuid`)[0]?.status==='completed';
 const counts=async()=>await fetch('http://127.0.0.1:55453/counts').then(r=>r.json()) as {writer:number;forbiddenTelegram:number};
 const timing=await owner(),primary=new WebDeliveryWorker({store:repo,transport});
 primary.start(); // Uses the unchanged production default of 1000 ms.
 try{
  await until(()=>complete(timing.opening),'native scene start');
  const samples:number[]=[];
  for(const phase of [75,900,250,700,125,550,325,800,420,625]){
   await sleep(phase);
   const op=await repo.enqueue(timing.user,timing.code,'message',randomUUID(),'The park path looks quiet.');
   const enqueued=performance.now();
   await until(async()=>ackAt.has(op.event_id),'real ingress 202 acknowledgement');
   samples.push(Math.round(ackAt.get(op.event_id)!-enqueued));
  }
  const sorted=[...samples].sort((a,b)=>a-b);
  t.diagnostic('Worker enqueue commit observed to verified n8n ACK, ms '+JSON.stringify({poll_ms:1000,samples,p50:sorted[4],p95:sorted[9]}));
 }finally{await primary.stop();}
 await until(async()=>!(await db`SELECT 1 FROM app_private.web_operations WHERE user_id=${timing.user} AND status NOT IN ('completed','stale','failed') LIMIT 1`).length,'native timings complete');
 const second=await owner(),burst=new WebDeliveryWorker({store:repo,transport,pollMs:300}); // Existing native browser fixture cadence.
 burst.start();
 try{
  await until(()=>complete(second.opening),'native burst scene start');
  const start=await counts(),texts=['A small bird is near the bench.','The path continues past the fountain.'];
  const first=await repo.enqueue(second.user,second.code,'message',randomUUID(),texts[0]!);
  const last=await repo.enqueue(second.user,second.code,'message',randomUUID(),texts[1]!);
  await until(()=>complete(last.event_id),'winning revision committed');
  const ackToCommitObservedMs=Math.round(performance.now()-ackAt.get(last.event_id)!);
  assert.ok(await complete(first.event_id));
  const receipts=await db`SELECT result,event_id FROM app_private.engine_event_receipts WHERE event_id IN (${first.event_id},${last.event_id}) ORDER BY (result->>'debounce_revision')::int`;
  assert.deepEqual(receipts.map(r=>r.event_id),[first.event_id,last.event_id]);
  const losing=receipts[0]!.result,winning=receipts[1]!.result;
  assert.equal(winning.debounce_revision,losing.debounce_revision+1);
  const turns=await db`SELECT n,user_message,assistant_text FROM public.chat_turns WHERE chat_id=${winning.chat_id} AND assistant_text IS NOT NULL`;
  assert.equal(turns.length,1);assert.equal(Number(turns[0]!.n),winning.turn_no);
  assert.ok(texts.every(message=>turns[0]!.user_message.includes(message)));
  assert.ok(turns[0]!.user_message.indexOf(texts[0]!)<turns[0]!.user_message.indexOf(texts[1]!));
  const history=await repo.history(second.user,second.code);
  assert.ok(history.messages.some(m=>m.role==='assistant' && m.text===turns[0]!.assistant_text));
  const stale=await db`SELECT app_private.engine_commit_turn(${JSON.stringify({...losing,assistant_text:'Superseded fixture answer'})}::text::jsonb) AS result`;
  assert.equal(stale[0]!.result.status,'stale');
  assert.deepEqual((await repo.history(second.user,second.code)).messages,history.messages);
  const end=await counts();assert.equal(end.writer-start.writer,1);assert.equal(end.forbiddenTelegram,start.forbiddenTelegram);
  t.diagnostic('Native merge '+JSON.stringify({operations:2,receipts:2,winning_revision:winning.debounce_revision,writer_calls:1,assistant_turns:1,stale_commit:'rejected',web_to_telegram:0,ack_to_commit_observed_ms:ackToCommitObservedMs}));
 }finally{await burst.stop();}
});

function installQueuePlans(){
 const plan={sku:'neutral',title:'Neutral',description:'Neutral',label:'Neutral',button_text:'Neutral',amount_xtr:10,amount_rub:100};setMediaPlanFixture('subscriptions',[{...plan,days:7}]);setMediaPlanFixture('photos',[{...plan,sku:'fixture-photo'}]);setMediaPlanFixture('actions',[{...plan,sku:'fixture-action',feature_key:'scene_unlock'}]);
}

test('stored Web photo offers and unlocks retain panel identity on event replay', async t => {
 const url=new URL(process.env.TEST_DATABASE_URL!);
 assert.equal(url.hostname,'127.0.0.1');assert.ok(url.pathname.includes('gateway_test')||url.pathname==='/mp_v31_release_g4_commerce_test');
 process.env.DATABASE_URL=url.href;process.env.NODE_ENV='test';installTestEnv();installQueuePlans();
 const [{WebRepository},{WebCommerceRepository},{assertWebContract}]=await Promise.all([
   import('../src/modules/chats/webRepository.js'),import('../src/modules/commerce/webPurchaseRepository.js'),import('./support/webContract.js')]);
 const queries:string[]=[];
 const db=postgres(url.href,{prepare:false,onnotice:()=>{},debug(_connection,statement){queries.push(statement);}});
 t.after(()=>db.end());
 const reader=new WebRepository(db),commerce=new WebCommerceRepository(db);
 const [{user_id:user},foreign]=await db`INSERT INTO public.users(display_name) VALUES('Panel fixture'),('Separate panel fixture') RETURNING user_id` as [{user_id:string},{user_id:string}];
 const [chat]=await db`INSERT INTO public.chat_state(user_id,source,character_i,current_turn_no) VALUES(${user},'web',1,42) RETURNING chat_id,chat_code`;
 const code=chat!.chat_code as string,scene='media-event-'+randomUUID(),signature='panel-'+randomUUID();
 await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${chat!.chat_id},${scene},'roleplay',1)`;
 await db`UPDATE public.chat_state SET active_scene_session_id=${scene} WHERE chat_id=${chat!.chat_id}`;
 const [first,second,closed]=[randomUUID(),randomUUID(),randomUUID()] as const;
 for(const media of [first,second,closed])await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status)
   VALUES(1,${media},${signature},'fixture',${media+'.jpg'},'ready')`;
 const input={sku:'fixture',media_signature:signature,scene_session_id:scene,turn_no:7,price:{amount:'100',currency:'CRD'},price_required:10};
 const panel=(await commerce.recordOffer(user,code,{...input,media_id:first})).panel_id;
 await commerce.recordOffer(user,code,{...input,media_id:first,turn_no:42});
 await commerce.recordOffer(user,code,{...input,media_id:second,panel_id:panel,turn_no:10});
 await commerce.recordOffer(user,code,{...input,media_id:closed,turn_no:15});
 const offers=await reader.events(user,code);
 const offered=offers.events.filter(e=>e.type==='media_offer');
 assert.equal(offered.length,4);
 for(const e of offered.slice(0,3)){
   assert.equal(e.data.anchor_message_id,'t:7');assert.equal(e.data.turn_no,7);
   assert.equal(e.data.panel_id,String(panel));assert.equal(e.data.panel_media_id,first);
   assert.equal(e.data.scene_session_id,scene);assert.equal('photo_url' in e.data,false);
 }
 const locked=await commerce.gallery(user,code);
 for(const row of locked.media){assert.equal(row.unlocked,false);assert.ok(row.created_at?.includes('T'));}
 assertWebContract('Gallery',locked);
 await db`SELECT app_private.web_publish(${chat!.chat_id},'media_offer',${db.json({media_kind:'photo',media_id:first,sku:'fixture',scene_session_id:scene})})`;
 for(const [i,id] of [first,second].entries())await db`INSERT INTO public.chat_messages
   (chat_id,scene_session_id,turn_no,seq_in_turn,sender_type,direction,source,event_type,message_type,payload_json)
   VALUES(${chat!.chat_id},${scene},42,${i+1},'assistant','outbound','web','media.photo.unlocked.subscription','image',${db.json({uuid:id})})`;
 const counts=async()=> (await db`SELECT (SELECT count(*) FROM public.chat_messages WHERE chat_id=${chat!.chat_id}) AS messages,
   (SELECT count(*) FROM app_private.credit_ledger WHERE user_id=${user}) AS ledger,
   (SELECT count(*) FROM app_private.web_purchases WHERE user_id=${user}) AS purchases,
   (SELECT count(*) FROM app_private.web_events WHERE chat_id=${chat!.chat_id}) AS events`)[0];
 const before=await counts();queries.length=0;
 const page=await reader.events(user,code,offers.cursor);
 const readQueries=queries.slice();assertWebContract('EventPage',page);
 const legacy=page.events.find(e=>e.type==='media_offer')!;
 assert.equal(legacy.data.anchor_message_id,'t:7');assert.equal(legacy.data.panel_media_id,first);
 assert.equal('photo_url' in legacy.data,false);
 const unlocked=page.events.filter(e=>e.type==='media_unlocked');assert.equal(unlocked.length,2);
 for(const [i,e] of unlocked.entries()){
   assert.equal(e.data.media_id,[first,second][i]);assert.equal(e.data.anchor_message_id,'t:7');
   assert.equal(e.data.panel_id,String(panel));assert.equal(e.data.panel_media_id,first);
   assert.ok(String(e.data.photo_url).includes(String(e.data.media_id)));
 }
 assert.equal(readQueries.filter(q=>/FROM public\.media_catalog WHERE uuid=ANY/i.test(q)).length,1,'one authorized catalog batch');
 assert.ok(!readQueries.some(q=>/media_load_media_context|webProductPlans|video_deliveries/.test(q)));
 assert.deepEqual(await reader.events(user,code,offers.cursor),page);
 assert.deepEqual(await counts(),before);
 await assert.rejects(reader.events(foreign.user_id,code),{code:'chat_not_found'});
 const gallery=await commerce.gallery(user,code);assertWebContract('Gallery',gallery);
 for(const row of gallery.media){const anchor=row.media_id===closed?'t:15':'t:7';
   assert.equal((row as {anchor_message_id?:string}).anchor_message_id,anchor);
   assert.equal(row.unlocked,row.media_id!==closed);if(!row.unlocked)assert.equal('photo_url' in row,false);}
 // An already delivered photo from a previous scene still resolves against the
 // original scene after a new panel has used the same photo and panel number.
 const later='later-'+randomUUID();
 await db`INSERT INTO public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) VALUES(${chat!.chat_id},${later},'roleplay',1)`;
 await db`UPDATE public.chat_state SET active_scene_session_id=${later} WHERE chat_id=${chat!.chat_id}`;
 await commerce.recordOffer(user,code,{...input,scene_session_id:later,media_id:first,panel_id:panel,turn_no:29});
 const replay=(await reader.events(user,code,offers.cursor)).events;
 assert.deepEqual(replay.filter(e=>e.type==='media_unlocked'),unlocked);
 assert.equal(replay.filter(e=>e.type==='media_offer'&&e.data.scene_session_id===later)[0]?.data.anchor_message_id,'t:29');
 const restored=await commerce.gallery(user,code);assertWebContract('Gallery',restored);
 const forBothScenes=restored.media.filter(row=>row.media_id===first);
 assert.deepEqual(forBothScenes.map(row=>[row.scene_session_id,(row as {anchor_message_id?:string}).anchor_message_id,row.unlocked]),[[scene,'t:7',true],[later,'t:29',true]]);
 await db`INSERT INTO public.chat_messages
   (chat_id,scene_session_id,turn_no,seq_in_turn,sender_type,direction,source,event_type,message_type,payload_json)
   VALUES(${chat!.chat_id},${later},43,1,'assistant','outbound','web','media.photo.unlocked.subscription','image',${db.json({uuid:first})})`;
 const afterOpening=(await commerce.gallery(user,code)).media.filter(row=>row.media_id===first);
 assert.deepEqual(afterOpening.map(row=>(row as {anchor_message_id?:string}).anchor_message_id).sort(),['t:29','t:7']);
 // Scene starts store a native opening against the greeting's message id,
 // without a Web offer. Reusing that UUID later must preserve the greeting.
 const startPhoto=randomUUID(),beforeStart=(await reader.events(user,code)).cursor;
 await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status)
   VALUES(1,${startPhoto},${signature},'fixture',${startPhoto+'.jpg'},'ready')`;
 await db`INSERT INTO public.chat_messages
   (chat_id,scene_session_id,turn_no,scene_turn_no,seq_in_turn,sender_type,direction,source,event_type,message_type,payload_json)
   VALUES(${chat!.chat_id},${later},44,-1,1,'assistant','outbound','web','media.photo.unlocked.free','image',${db.json({uuid:startPhoto,action_kind:'scene_start'})})`;
 await commerce.recordOffer(user,code,{...input,scene_session_id:later,media_id:startPhoto,turn_no:45});
 const startEvents=(await reader.events(user,code,beforeStart)).events;
 assert.equal(startEvents.find(e=>e.type==='media_unlocked')?.data.anchor_message_id,undefined);
 assert.equal(startEvents.find(e=>e.type==='media_offer')?.data.anchor_message_id,'t:45');
 const startGallery=await commerce.gallery(user,code);assertWebContract('Gallery',startGallery);
 const repeatedStart=startGallery.media.filter(row=>row.media_id===startPhoto);
 assert.deepEqual(repeatedStart.map(row=>row.anchor_message_id??null),[null,'t:45']);
 await db`INSERT INTO public.chat_messages
   (chat_id,scene_session_id,turn_no,seq_in_turn,sender_type,direction,source,event_type,message_type,payload_json)
   VALUES(${chat!.chat_id},${later},45,1,'assistant','outbound','web','media.photo.unlocked.subscription','image',${db.json({uuid:startPhoto})})`;
 const laterUnlocks=(await reader.events(user,code,beforeStart)).events.filter(e=>e.type==='media_unlocked');
 assert.deepEqual(laterUnlocks.map(e=>e.data.anchor_message_id??null),[null,'t:45']);
 t.diagnostic(JSON.stringify({page_events:page.events.length,confirmed_photos:unlocked.length,
  metadata_queries:readQueries.filter(q=>q.includes('jsonb_to_recordset')).length,catalog_batches:1,
  purchases_unchanged:true,ledger_unchanged:true,replayed:true}));
});

test('actual PostgreSQL Web operation recovery and projection boundaries',async t=>{
 const url=process.env.TEST_DATABASE_URL!;assert.ok(url&&new URL(url).hostname==='127.0.0.1'&&(new URL(url).pathname.includes('gateway_test')||new URL(url).pathname==='/mp_v31_release_g4_commerce_test'),'Dedicated local gateway test DB required');
 process.env.DATABASE_URL=url;process.env.NODE_ENV='test';installTestEnv();installQueuePlans();
 const [{WebRepository},{WebDeliveryWorker,createWebDeliveryTransport}]=await Promise.all([import('../src/modules/chats/webRepository.js'),import('../src/web/delivery.js')]);
 const db=postgres(url,{max:20,prepare:false,onnotice:()=>{}});t.after(()=>db.end());const repo=new WebRepository(db); await db`update app_private.web_operations set status='stale' where status in ('accepted','delivering','delivered','processing')`;
 const owner=async()=>{const userId=(await repo.bootstrap({auth_user_id:randomUUID(),display_name:'Queue fixture',locale:'en',is_anonymous:false})).user_id;await repo.updateMe(userId,{language:'en'});await repo.confirmAge(userId);await repo.acceptTerms(userId);const {chat}=await repo.createChat(userId,1,'roleplay',randomUUID());const [row]=await db`select chat_id from public.chat_state where chat_code=${chat.chat_code}`;const chatId=Number(row!.chat_id),scene='queue-'+randomUUID();await db`insert into public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) values(${chatId},${scene},'roleplay',1)`;await db`update public.chat_state set active_scene_session_id=${scene},current_turn_no=0,scene_turn_no=0 where chat_id=${chatId}`;await db`update app_private.web_operations set status='completed' where chat_id=${chatId}`;return {userId,chatId,code:chat.chat_code,scene};};
 const enqueue=async(o:Awaited<ReturnType<typeof owner>>)=>repo.enqueue(o.userId,o.code,'message',randomUUID(),'Neutral input');
 // A worker polls after enqueue. PostgreSQL timestamps carry microseconds, while JS Date truncates them.
 const nextPoll=()=>new Date(Date.now()+1000);
 const claim=async(maxAttempts=5)=>repo.claimNext({leaseToken:randomUUID(),leaseMs:30000,maxAttempts,now:nextPoll()});
 const ingest=async(event:unknown)=>(await db`select app_private.web_ingest_event(${JSON.stringify(event)}::text::jsonb) as result`)[0]!.result;
 const commit=async(c:any)=>{await db`insert into public.chat_turns(chat_id,n,scene_session_id,scene_turn_no) values(${c.chat_id},${c.turn_no},${c.scene_session_id},${c.scene_turn_no}) on conflict do nothing`;return (await db`select app_private.engine_commit_turn(${JSON.stringify({...c,assistant_text:'Neutral answer',next_reply_options:['Next']})}::text::jsonb) as result`)[0]!.result;};
 const age=async(id:string)=>db`update app_private.web_operations set updated_at=now()-interval '6 minutes',next_attempt_at=now()-interval '1 second',lease_until=now()-interval '1 second' where event_id=${id}::uuid`;
 await t.test('real HTTP 202 before ingest remains recoverable and commit is single effect',async()=>{
  const o=await owner(),op=await enqueue(o);const received:string[]=[];const server=createServer(async(req,res)=>{let body='';for await(const part of req)body+=part;const e=JSON.parse(body);received.push(e.event_id);res.writeHead(202,{'content-type':'application/json'});res.end(JSON.stringify({accepted:true,event_id:e.event_id}));});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{const worker=new WebDeliveryWorker({store:repo,now:nextPoll,transport:createWebDeliveryTransport({url:`http://127.0.0.1:${(server.address() as AddressInfo).port}/events`,secret:'synthetic',allowLoopbackHttp:true})});assert.equal(await worker.runOnce(),'delivered');assert.equal((await db`select status from app_private.web_operations where event_id=${op.event_id}`)[0]!.status,'delivered');await age(op.event_id);const retry=await claim();assert.equal(retry!.event.event_id,op.event_id);const first=await ingest(retry!.event);assert.equal(first.accepted,true);await repo.settleDelivered(op.event_id,retry!.leaseToken,new Date());await age(op.event_id);const resumed=await claim();const repeated=await ingest(resumed!.event);assert.equal(repeated.accepted,true);assert.equal(repeated.is_duplicate,true);assert.equal(repeated.debounce_revision,first.debounce_revision);assert.equal((await commit(repeated)).accepted,true);assert.equal((await commit(repeated)).is_duplicate,true);await repo.settleDelivered(op.event_id,resumed!.leaseToken,new Date());assert.equal((await db`select status from app_private.web_operations where event_id=${op.event_id}`)[0]!.status,'completed');assert.equal(Number((await db`select count(*) n from public.chat_messages where source_event_id=${op.event_id}`)[0]!.n),1);assert.deepEqual(received,[op.event_id]);}finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
 });
 await t.test('ambiguous delivery after ingest retries the same receipt and can resume engine',async()=>{const o=await owner(),op=await enqueue(o),first=await claim();const data=await ingest(first!.event);await repo.settleFailure(op.event_id,first!.leaseToken,{code:'delivery_network_error',terminal:false,retryAt:new Date(0)},new Date());assert.equal(await claim(),null);assert.equal((await db`select status from app_private.web_operations where event_id=${op.event_id}`)[0]!.status,'processing');await age(op.event_id);const resume=await claim();assert.equal(resume!.event.event_id,op.event_id);const resumed=await ingest(resume!.event);assert.equal(resumed.accepted,true);assert.equal(resumed.is_duplicate,true);assert.equal((await commit(data)).accepted,true);});
 await t.test('exhaustion drops only its inbound effect and rejects late Writer',async()=>{const o=await owner(),op=await enqueue(o),c=await claim();const data=await ingest(c!.event);await db`update app_private.web_operations set attempts=5 where event_id=${op.event_id}`;await age(op.event_id);assert.equal(await claim(),null);const [state]=await db`select o.status,m.processing_status from app_private.web_operations o join public.chat_messages m on m.source_event_id=o.event_id::text where o.event_id=${op.event_id}`;assert.equal(state!.status,'failed');assert.equal(state!.processing_status,'dropped');assert.equal((await commit(data)).status,'stale');assert.equal((await ingest(c!.event)).accepted,false);});
 await t.test('older batched operation is not failed while the newer revision can settle both',async()=>{const o=await owner(),old=await enqueue(o),c1=await claim();await ingest(c1!.event);const next=await enqueue(o),c2=await claim();assert.equal(c2!.event.event_id,next.event_id);const data=await ingest(c2!.event);await db`update app_private.web_operations set attempts=5 where event_id=${old.event_id}`;await age(old.event_id);assert.equal(await claim(),null);assert.equal((await db`select status from app_private.web_operations where event_id=${old.event_id}`)[0]!.status,'processing');assert.equal((await commit(data)).accepted,true);assert.equal((await db`select count(*) n from app_private.web_operations where event_id in (${old.event_id},${next.event_id}) and status='completed'`)[0]!.n,'2');});
 await t.test('concurrent claimers grant one lease and a scene reset makes old Writer stale',async()=>{const o=await owner(),op=await enqueue(o);const claims=await Promise.all(Array.from({length:10},()=>claim()));assert.equal(claims.filter(Boolean).length,1);const data=await ingest(claims.find(Boolean)!.event);const next='reset-'+randomUUID();await db`insert into public.chat_scene_sessions(chat_id,scene_session_id,scene_mode,character_i) values(${o.chatId},${next},'fast',1)`;await db`update public.chat_state set active_scene_session_id=${next} where chat_id=${o.chatId}`;assert.equal((await commit(data)).status,'stale');assert.equal((await db`select status from app_private.web_operations where event_id=${op.event_id}`)[0]!.status,'stale');});
 await t.test('mixed-channel batch defers while Telegram is live and rejects its late Writer after expiry',async()=>{const o=await owner(),op=await enqueue(o),c=await claim();const input=await ingest(c!.event);const newerRevision=Number(input.debounce_revision)+1;await db`update public.chat_state set debounce_revision=${newerRevision} where chat_id=${o.chatId}`;await db`insert into public.chat_messages(chat_id,scene_session_id,turn_no,scene_turn_no,seq_in_turn,sender_type,direction,source,event_type,message_type,message_text,debounce_revision,processing_status) values(${o.chatId},${o.scene},${input.turn_no},${input.scene_turn_no},2,'user','inbound','telegram','message.text.received','text','Neutral Telegram',${newerRevision},'batched')`;await db`update app_private.web_operations set attempts=5 where event_id=${op.event_id}`;await age(op.event_id);assert.equal(await claim(),null);assert.equal((await db`select status from app_private.web_operations where event_id=${op.event_id}`)[0]!.status,'processing');await db`update public.chat_messages set created_at=now()-interval '6 minutes' where chat_id=${o.chatId} and source='telegram'`;await age(op.event_id);assert.equal(await claim(),null);assert.equal((await db`select status from app_private.web_operations where event_id=${op.event_id}`)[0]!.status,'failed');assert.equal((await commit({...input,debounce_revision:newerRevision})).status,'stale');});
 await t.test('bounded selection does not starve another chat behind 110 blocked messages',async()=>{const blocked=await owner();await db`update app_private.web_operations set status='processing',updated_at=now() where chat_id=${blocked.chatId} and action='scene_start'`;await db`insert into app_private.web_operations(event_id,user_id,chat_id,client_message_id,action,fingerprint,envelope) select id,${blocked.userId},${blocked.chatId},'blocked-'||n,'message','fixture',jsonb_build_object('event_id',id,'user_id',${blocked.userId}::text,'chat_id',${blocked.chatId}::bigint,'character_i',1,'scene_mode','roleplay','source','web','action','message','data',jsonb_build_object('client_message_id','blocked-'||n,'user_message','Neutral')) from (select gen_random_uuid() id,n from generate_series(1,110) n) fixture`;const active=await owner(),op=await enqueue(active),c=await claim();assert.equal(c!.event.event_id,op.event_id);await db`update app_private.web_operations set status='stale' where chat_id in (${blocked.chatId},${active.chatId})`;});
 await t.test('event cursors stay numerically ordered after the first double-digit cursor',async()=>{const o=await owner();await db`select app_private.web_publish(${o.chatId},'operation_status',jsonb_build_object('operation_id',gen_random_uuid(),'status','completed')) from generate_series(1,12)`;const all=await repo.events(o.userId,o.code,'0');assert.ok(all.events.length>=12);assert.deepEqual(all.events.map(e=>Number(e.cursor)),Array.from({length:all.events.length},(_,index)=>index+1));const remaining=await repo.events(o.userId,o.code,'1');assert.deepEqual(remaining.events.map(e=>e.cursor),all.events.slice(1).map(e=>e.cursor));assert.equal(all.cursor,all.events.at(-1)!.cursor);assert.equal((await repo.events(o.userId,o.code,all.cursor)).events.length,0);await db`delete from app_private.web_events where chat_id=${o.chatId} and cursor=5`;await assert.rejects(repo.events(o.userId,o.code,'0'),{code:'event_cursor_gap'});});
 await t.test('snapshot survives event retention, scopes operation recovery and consumes quick replies',async()=>{const o=await owner(),foreign=await owner(),op=await enqueue(o);await db`update app_private.web_operations set status='completed' where event_id=${op.event_id}`;const quick={scene_session_id:o.scene,turn_no:0,options:[{option_index:1,reply_text:'Neutral option',next_replies:null}]};await db`select app_private.web_publish(${o.chatId},'quick_replies',${JSON.stringify(quick)}::text::jsonb)`;const before=await repo.history(o.userId,o.code);assert.deepEqual(before.quick_replies,quick);await db`delete from app_private.web_events where chat_id=${o.chatId}`;const after=await repo.history(o.userId,o.code);assert.deepEqual(after.quick_replies,quick);assert.equal(after.event_cursor,before.event_cursor);await assert.rejects(repo.events(o.userId,o.code,'0'),{code:'event_cursor_gap'});const events=await repo.events(o.userId,o.code,after.event_cursor,100,[op.event_id]);assert.equal(events.operations[0]!.status,'completed');assert.equal(events.operations[0]!.client_message_id,op.client_message_id);assert.equal((await repo.events(foreign.userId,foreign.code,(await repo.history(foreign.userId,foreign.code)).event_cursor,100,[op.event_id])).operations.length,0);const next=await enqueue(o),c=await claim();assert.equal(c!.event.event_id,next.event_id);await ingest(c!.event);assert.equal((await repo.history(o.userId,o.code)).quick_replies,null);await db`update app_private.web_operations set status='stale' where event_id=${next.event_id}`;});
});

test('standard Web opening resolves authorized photos without replacing asset URLs in other contexts',async t=>{
 const url=new URL(process.env.TEST_DATABASE_URL!);
 assert.equal(url.hostname,'127.0.0.1');assert.ok(url.pathname.includes('test'));
 process.env.DATABASE_URL=url.href;installTestEnv();installQueuePlans();
 const [{WebRepository},{WebCommerceRepository},{MediaCatalogRepository},{config}]=await Promise.all([
   import('../src/modules/chats/webRepository.js'),import('../src/modules/commerce/webPurchaseRepository.js'),
   import('../src/modules/media/catalogRepository.js'),import('../src/config.js')]);
 const db=postgres(url.href,{prepare:false,onnotice:()=>{}});t.after(()=>db.end());
 const repo=new WebRepository(db),commerce=new WebCommerceRepository(db),catalog=new MediaCatalogRepository(db);
 const paths={
  '432c8daa-25d0-49dc-8648-5ffb294b41c3':'Vivian_fast_scenestart.webp',
  '376f9970-5e99-4338-bd5e-1189c0ad856c':'vivian_roleplay_scenestart.webp',
  '021c2a53-14d0-4fdd-a068-17febd6e8c61':'Yuffie_fast_scenestart.webp',
  '8c612522-2d2a-4d5c-bd06-88d4036a256c':'Yuffie_roleplay_scenestart.webp',
  '8766c729-654b-4372-8a71-82af806405e3':'Eva_fast_scenestart.webp',
  'f1f1067a-42a6-419f-a6a7-cfbedcca5152':'Eva_roleplay_scenestart.webp',
  '2dc204a5-ba87-45fb-b1d8-61336d34705b':'Nicole_fast_scenestart.webp',
  '9eba4541-b895-44b4-8eed-4c333d0aaec6':'Nicole_roleplay_scenestart.webp',
 };
 const ordinary='https://assets.example.test/ordinary.png';
 for(const [id,path] of Object.entries(paths)){
   assert.ok(catalog.resolveWebPhotoUrl(id,ordinary,'web','scene_start')?.endsWith('/scenestarts/'+path));
   assert.equal(catalog.resolveWebPhotoUrl(id,ordinary,'web','fast_scene_skip'),ordinary);
   assert.equal(catalog.resolveWebPhotoUrl(id,ordinary,'web','photo_request'),ordinary);
   assert.equal(catalog.resolveWebPhotoUrl(id,ordinary,'telegram','scene_start'),ordinary);
 }
 const previous=config.webCredits.enabled;config.webCredits.enabled=true;
 t.after(()=>{config.webCredits.enabled=previous;});
 const user=(await repo.bootstrap({auth_user_id:randomUUID(),is_anonymous:true,display_name:'Neutral opening test',locale:'en'})).user_id;
 await repo.updateMe(user,{language:'en'});await repo.confirmAge(user);await repo.acceptTerms(user);
 const {chat,operation}=await repo.createChat(user,1,'roleplay',randomUUID());assert.ok(operation);
 const id='376f9970-5e99-4338-bd5e-1189c0ad856c',path=paths[id],signature='outside_close_standing_casual_front';
 await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status)
  VALUES(1,${id},${signature},'media_bucket','old-start.png','ready') ON CONFLICT DO NOTHING`;
 await db`UPDATE public.character_scene_starts SET start_photo_uuids_json=${db.json([id])},
  exposition_translations_json='{"en":"Neutral opening exposition"}', greeting_translations_json='{"en":"Neutral welcome"}'
  WHERE character_i=1 AND entry_type='roleplay' AND preset_order=0`;
 const execute=async(eventId:string,credit=true)=>{
  const [saved]=await db`SELECT envelope FROM app_private.web_operations WHERE event_id=${eventId}`;
  assert.equal(saved!.envelope.credit_photo_policy??false,credit);
  assert.equal(saved!.envelope.daily_photo_limit,credit?undefined:config.DAILY_FREE_LIMITS_JSON.photos);
  const {credit_photo_policy:_,...wire}=saved!.envelope;
  await db`SELECT app_private.web_start_scene(${db.json(wire)})`;
 };
 await execute(operation.event_id);
 const before=await repo.history(user,chat.chat_code);
 assert.deepEqual(new Set(before.messages.map(m=>m.opening_part)),new Set(['exposition','photo','greeting']));
 assert.ok(before.messages.find(m=>m.opening_part==='photo')?.photo_url?.endsWith('/scenestarts/'+path));
 const photo=(await commerce.gallery(user,chat.chat_code)).media.find(m=>m.media_id===id&&m.unlocked);
 assert.ok(photo && 'photo_url' in photo && photo.photo_url?.endsWith('/scenestarts/'+path));
 const reset=await repo.enqueue(user,chat.chat_code,'reset',randomUUID(),undefined,'roleplay');await execute(reset.event_id);
 const after=await repo.history(user,chat.chat_code);assert.notEqual(after.scene_session_id,before.scene_session_id);
 assert.ok(after.messages.every(m=>m.scene_session_id===after.scene_session_id));
 assert.ok(after.messages.find(m=>m.opening_part==='photo')?.photo_url?.endsWith('/scenestarts/'+path));
 const events=await repo.events(user,chat.chat_code,before.event_cursor,100,[operation.event_id,reset.event_id]);
 assert.equal(events.cursor,after.event_cursor);assert.deepEqual(events.operations.map(row=>row.status),['completed','completed']);
 assert.ok(events.events.some(event=>event.type==='scene'&&event.data.scene_session_id===after.scene_session_id));
 assert.equal((await commerce.gallery(user,chat.chat_code)).media.filter(m=>m.media_id===id&&m.unlocked).length,1);
 config.webCredits.enabled=false;
 const legacy=await repo.enqueue(user,chat.chat_code,'reset',randomUUID(),undefined,'roleplay');
 await execute(legacy.event_id,false);
 const legacyPage=await repo.history(user,chat.chat_code);
 const legacyPhoto=legacyPage.messages.find(m=>m.opening_part==='photo');
 assert.ok(legacyPhoto?.photo_url?.endsWith('/scenestarts/'+path));
 const [nav]=await db`SELECT event_type FROM public.chat_messages WHERE id=${legacyPhoto!.id.slice(2)}::bigint`;
 assert.equal(nav!.event_type,'media.photo.viewed.nav');
});
