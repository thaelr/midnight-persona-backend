import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import postgres from 'postgres';
import {admitMessage,loadDailyMessageUsage} from '../src/modules/access/messageQuota.js';

const url=process.env.TEST_DATABASE_URL;
const hash=()=>createHash('sha256').update(randomUUID()).digest('hex');
const zone='Europe/Moscow';
const telegramId=()=>String(BigInt('0x'+randomUUID().replaceAll('-','').slice(0,12)));

test('proved reconciliation accounts for each committed admission once under both lock orders',{skip:!url},async()=>{
 const target=new URL(url!);
 assert.ok(['localhost','127.0.0.1'].includes(target.hostname) && target.pathname.includes('test'));
 const db=postgres(url!,{prepare:false,max:8,onnotice:()=>{}});
 const account=async(provider:string,external:string)=>{
  const [u]=await db`insert into public.users(display_name) values ('Continuity fixture') returning user_id`;
  await db`insert into public.user_identities(user_id,provider,external_id) values (${u!.user_id},${provider},${external})`;
  return String(u!.user_id);
 };
 const chat=async(owner:string,character:number,tg:string|null=null)=>{
  const [c]=await db`insert into public.chat_state(chat_id,user_id,character_i,source,source_user_id,is_active,active_scene_session_id)
   values(coalesce(${tg}::bigint,nextval('public.web_chat_id_seq')),${owner},${character},${tg?'telegram':'web'},${tg}::bigint,true,${randomUUID()}) returning chat_id`;
  return Number(c!.chat_id);
 };
 const challenge=async(user:string,auth:string)=>{
  const c=hash();
  await db`insert into app_private.web_telegram_link_challenges(challenge_hash,user_id,auth_user_id,expires_at)
   values(${c},${user},${auth},now()+interval '10 minutes')`;return c;
 };
 const confirm=async(q:Pick<typeof db,'unsafe'>,user:string,auth:string,c:string,tg:string,proof:string)=>
  (await q.unsafe('select app_private.web_complete_telegram_link($1::varchar,$2,$3,$4,$5) as r',[user,auth,c,tg,proof]))[0]!.r;
 const bootstrap=async(auth:string,tg:string)=>(await db`select app_private.web_bootstrap_identity(${auth},null,${tg}) as r`)[0]!.r;
 const admit=(u:string,c:number,source:'web'|'telegram',id=randomUUID())=>db.begin(tx=>admitMessage(tx,u,c,source,id,zone,20));
 const usage=(u:string)=>loadDailyMessageUsage(db,u,zone);
 try{
  for(const keepOtherLogin of [true,false]){
   const auth=randomUUID(),tg=telegramId(),web=await account('supabase',auth),original=await account('telegram',tg);
   const wc=await chat(web,1),tc=await chat(original,1,tg),otherChat=await chat(original,2);
   const [before]=await db`select active_scene_session_id from public.chat_state where chat_id=${wc}`;
   if(keepOtherLogin){
    const otherAuth=randomUUID();
    assert.deepEqual(await bootstrap(otherAuth,tg),{status:'linked',user_id:original});
    assert.deepEqual(await bootstrap(otherAuth,tg),{status:'linked',user_id:original});
   }
   await admit(web,wc,'web');await admit(original,otherChat,'web');
   assert.deepEqual(await bootstrap(auth,tg),{status:'error',code:'telegram_identity_conflict'});
   assert.equal((await db`select is_active from public.chat_state where chat_id=${tc}`)[0]!.is_active,true);
   const c=await challenge(web,auth),proof=hash(),accepted=randomUUID();
   const first=await db.reserve();await first`BEGIN`;
   try{
    assert.equal((await admitMessage(first,original,tc,'telegram',accepted,zone,20)).allowed,true);
    assert.equal((await confirm(db,web,auth,c,tg,proof)).code,'account_busy');
    assert.equal((await db`select consumed_at from app_private.web_telegram_link_challenges where challenge_hash=${c}`)[0]!.consumed_at,null);
    await first`COMMIT`;
   }finally{await first`ROLLBACK`;first.release();}

   const merger=await db.reserve(),late=await db.reserve();await merger`BEGIN`;await late`BEGIN`;
   try{
    const linked=await confirm(merger,web,auth,c,tg,proof);
    assert.deepEqual(linked,{status:'linked',user_id:web});
    const [pid]=await late`select pg_backend_pid() as id`;
    const lateResult=assert.rejects(admitMessage(late,original,tc,'telegram',randomUUID(),zone,20),/chat owner changed/);
    // Prove that admission has reached the DB lock, then commit the merge.
    const deadline=Date.now()+5000;
    while(!(await db`select cardinality(pg_blocking_pids(${pid!.id}))>0 as blocked`)[0]!.blocked){
     if(Date.now()>deadline)assert.fail('admission never waited for reconciliation');
     await new Promise(resolve=>setTimeout(resolve,10));
    }
    await merger`COMMIT`;await lateResult;await late`ROLLBACK`;
   }finally{await merger`ROLLBACK`;await late`ROLLBACK`;merger.release();late.release();}
   assert.deepEqual(await confirm(db,web,auth,c,tg,proof),{status:'linked',user_id:web});
   assert.equal((await admit(original,tc,'telegram',accepted)).allowed,true);
   assert.equal(await usage(web),keepOtherLogin?2:3);assert.equal(await usage(original),keepOtherLogin?1:0);
   const [old]=await db`select user_id,is_active,active_scene_session_id,telegram_account_user_id from public.chat_state where chat_id=${tc}`;
   assert.deepEqual(old,{user_id:original,is_active:false,active_scene_session_id:null,telegram_account_user_id:web});
   const [row]=await db`select user_id,chat_id::text,quota_owner_user_id from app_private.message_admissions where source='telegram' and message_key=${accepted}`;
   assert.deepEqual(row,{user_id:original,chat_id:String(tc),quota_owner_user_id:web});
   assert.deepEqual((await db`select active_scene_session_id from public.chat_state where chat_id=${wc}`)[0],before);
   assert.deepEqual(await bootstrap(auth,tg),{status:'linked',user_id:web});

   // Linking the same Telegram identity again carries its old receipt through
   // the intermediate owner; that owner's separate Web login keeps its Web spend.
   const anotherAuth=randomUUID(),next=await account('supabase',anotherAuth);await chat(next,1);
   const nextChallenge=await challenge(next,anotherAuth);
   assert.equal((await confirm(db,next,anotherAuth,nextChallenge,tg,hash())).user_id,next);
   assert.equal(await usage(next),1);assert.equal(await usage(web),keepOtherLogin?1:2);
   assert.equal(await usage(original),keepOtherLogin?1:0);
  }
 }finally{await db.end();}
});
