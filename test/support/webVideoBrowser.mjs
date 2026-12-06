import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve,extname,sep} from 'node:path';
import {buildApp} from '../../src/server.ts';
import {WebError} from '../../src/web/types.ts';
import {config} from '../../src/config.ts';
import {LocalizationService} from '../../src/localization.ts';
import {LocalizationRepository} from '../../src/localizationRepository.ts';
import {WebVideoAccess} from '../../src/modules/media/webVideoAccess.ts';
import {WebCommerceRepository} from '../../src/modules/commerce/webPurchaseRepository.ts';
import {WebFeaturesRepository} from '../../src/web/featuresRepository.ts';
import {WebCommerceService} from '../../src/web/commerce.ts';

// Run from the Gateway checkout with MP_VIDEO_BROWSER=1 and TEST_DATABASE_URL set to the isolated database.
// The Web checkout supplies its build, Playwright and two neutral video files.
export async function run({db,accounts,decisions,providers,o,m,photoScenario}){
 const web=resolve(process.env.MP_TEST_WEB_ROOT??'../midnight-persona-web');
 const {chromium,expect}=createRequire(resolve(web,'package.json'))('@playwright/test');
 const dist=resolve(web,'dist'),index=await readFile(resolve(dist,'index.html'));
 const second=randomUUID(),paired=randomUUID();
 if(!photoScenario){
  await db`INSERT INTO public.media_catalog(character_i,uuid,scene_hint,bucket_name,storage_path,status) VALUES(1,${paired},${m.signature},'fixture',${paired+'.png'},'ready')`;
  await db`INSERT INTO public.video_catalog(video_id,character_i,media_signature,source_photo_uuid,storage_path,status) VALUES(${second},1,${m.signature},${paired},${second+'.mp4'},'ready')`;
  await db`UPDATE public.users SET entitlements_jsonb='{"free_video_passes":1}' WHERE user_id=${o.userId}`;
 }
 const [identity]=await db`SELECT external_id FROM public.user_identities WHERE user_id=${o.userId} AND provider='supabase'`;
 const authId=identity.external_id,expires=Math.floor(Date.now()/1000)+3600;
 const foreignAuthId=randomUUID(),foreignToken='fixture-reader-'+randomUUID();
 const token=['eyJhbGciOiJIUzI1NiJ9',Buffer.from(JSON.stringify({sub:authId,exp:expires})).toString('base64url'),'fixture'].join('.');
 let origin;
 const signed=new Map(),requests=[];
 const videos=new WebVideoAccess(db,async(_bucket,path)=>{
  const color=path===m.vid+'.mp4'?'blue':path===second+'.mp4'?'green':null;
  assert.ok(color,'Only the two seeded clip paths may be signed');
  const signature=randomUUID();signed.set(signature,color);
  return origin+'/fixture/clips/'+color+'?key='+signature;
 });
 const commerce=new WebCommerceService(new WebCommerceRepository(db,videos),providers,decisions,accounts);
 const localizationService=new LocalizationService(new LocalizationRepository(db),{characterGalleryOrder:[],characterVoteUrl:''});
 const app=buildApp({logger:false,localizationService,web:{repository:accounts,commerce,features:new WebFeaturesRepository(accounts,db),authenticator:{
  async verify(header){
   const id=header==='Bearer '+token?authId:header==='Bearer '+foreignToken?foreignAuthId:null;
   if(!id)throw new WebError(401,'unauthorized');
   return {auth_user_id:id,is_anonymous:false,display_name:'Media fixture',locale:'en',...(photoScenario?{auth_methods:['email']}:{})};
  }
 }}});
 app.addHook('onResponse',async(req,reply)=>{
  if(req.url.includes('/web/')&&req.method==='POST'&&req.url.endsWith('/video'))requests.push({status:reply.statusCode,body:req.body});
 });
 app.get('/',(_req,reply)=>reply.type('text/html').send(index));
 app.get('/assets/*',async(req,reply)=>{
  const file=resolve(dist,'assets',req.params['*']);
  if(!file.startsWith(resolve(dist,'assets')+sep))return reply.code(404).send();
  const types={'.js':'application/javascript','.css':'text/css','.woff2':'font/woff2','.svg':'image/svg+xml','.mp4':'video/mp4'};
  return reply.type(types[extname(file)]??'application/octet-stream').send(await readFile(file));
 });
 app.get('/config.json',()=>({apiBaseUrl:origin,supabaseUrl:'https://mp-test.supabase.co',supabasePublishableKey:'fixture-public-key',termsUrl:origin+'/terms',privacyUrl:origin+'/privacy'}));
 app.get('/storage/v1/object/public/fixture/*',(_req,reply)=>reply.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#507480"/></svg>'));
 app.get('/fixture/clips/:color',async(req,reply)=>{
  const color=signed.get(req.query.key);
  if(color!==req.params.color||!['green','blue'].includes(color))return reply.code(403).send();
  return reply.type('video/webm').send(await readFile(resolve(web,'e2e/fixtures',color+'.webm')));
 });
 let browser;
 const oldBase=config.MEDIA_STORAGE_BASE_URL;
 try{
  origin=await app.listen({host:'127.0.0.1',port:0});
  config.MEDIA_STORAGE_BASE_URL=origin;
  browser=await chromium.launch();
  const context=await browser.newContext({serviceWorkers:'block'});
  await context.addInitScript(({token,authId,expires})=>{
   localStorage.setItem('mp.language','en');
   localStorage.setItem('sb-mp-test-auth-token',JSON.stringify({access_token:token,refresh_token:'fixture',token_type:'bearer',expires_in:3600,expires_at:expires,
    user:{id:authId,aud:'authenticated',role:'authenticated',app_metadata:{provider:'anonymous'},user_metadata:{},identities:[],created_at:'2026-01-01T00:00:00Z'}}));
  },{token,authId,expires});
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  const page=await context.newPage();
  if(photoScenario)return await photoScenario({db,page,context,origin,o,expect});
  await page.goto(origin+'/#chats/'+o.code);
  const panel=page.locator('.chat-photo-panel'),animate=panel.getByRole('button',{name:/Animate photo/}),prev=panel.getByRole('button',{name:'Previous item'});
  const play=async color=>{
   const clip=panel.locator('video[src*="/fixture/clips/'+color+'"]');
   await expect(clip).toBeVisible({timeout:22000});
   await clip.evaluate(async el=>{el.muted=true;await el.play();});
   await expect.poll(()=>clip.evaluate(el=>el.currentTime),{timeout:6000}).toBeGreaterThan(0);
   return clip;
  };
  const photo=panel.locator('[data-photo-id="'+m.id+'"] img');
  await expect(photo).toBeVisible();
  await expect.poll(()=>photo.evaluate(el=>el.naturalWidth)).toBeGreaterThan(0);
  const post=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/video'));
  await animate.click({timeout:15000});
  const accepted=await post;assert.equal(accepted.status(),202);
  const first=await accepted.json();
  const replay=await context.request.post(accepted.url(),{headers:{Authorization:'Bearer '+token},data:accepted.request().postDataJSON()});
  assert.equal(replay.status(),202);assert.equal((await replay.json()).delivery_id,first.delivery_id);
  await play('blue');await prev.click();await animate.click();
  await play('green');await page.reload();
  await play('green');await prev.click();await prev.click();
  const lastClip=await play('blue'),lastUrl=await lastClip.getAttribute('src');
  await page.close();
  const headers={Authorization:'Bearer '+foreignToken};
  const other=await context.request.post(origin+'/web/auth/bootstrap',{headers,data:{}});
  assert.equal(other.status(),200);assert.notEqual((await other.json()).user_id,o.userId);
  const language=await context.request.patch(origin+'/web/me',{headers,data:{language:'en'}});
  assert.equal(language.status(),200);
  for(const suffix of ['confirm-age','accept-terms']){
   const response=await context.request.post(origin+'/web/me/'+suffix,{headers,data:suffix==='confirm-age'?{confirmed:true}:{accepted:true}});
   assert.equal(response.status(),200);
  }
  const access=origin+first.access_path;
  const before=signed.size;
  const denied=await context.request.get(access,{headers});
  assert.equal(denied.status(),404);assert.equal((await denied.json()).error,'video_delivery_not_found');
  const unsigned=await context.request.get(access);
  assert.equal(unsigned.status(),401);
  assert.equal(signed.size,before,'Foreign and unauthenticated reads must not reach the signer');
  const renewal=await context.request.get(access,{headers:{Authorization:'Bearer '+token}});
  assert.equal(renewal.status(),200);
  const fresh=await renewal.json();
  assert.equal(fresh.delivery_id,first.delivery_id);assert.notEqual(fresh.video_url,lastUrl);
  assert.equal(new URL(fresh.video_url).origin,origin);assert.equal(signed.size,before+1);
  const binary=await context.request.get(fresh.video_url);assert.equal(binary.status(),200);assert.equal(binary.headers()['content-type'],'video/webm');
  const ledger=await db`SELECT delivery_id,video_id,photo_message_id::text AS panel,scene_session_id,requested_photo_uuid,source_photo_uuid,status,attempts FROM app_private.video_deliveries WHERE user_id=${o.userId} ORDER BY created_at,delivery_id`;
  assert.deepEqual(ledger.map(d=>[d.video_id,d.panel,d.status,d.attempts]),[[m.vid,String(m.panel),'delivered',1],[second,String(m.panel),'delivered',1]]);
  assert.deepEqual(ledger.map(d=>[d.scene_session_id,d.requested_photo_uuid,d.source_photo_uuid]),[[o.scene,m.id,m.id],[o.scene,m.id,paired]]);
  const [balances]=await db`SELECT entitlements_jsonb FROM public.users WHERE user_id=${o.userId}`;
  const [checkout]=await db`SELECT count(*)::int AS n FROM app_private.web_purchases WHERE user_id=${o.userId}`;
  assert.equal(balances.entitlements_jsonb.free_video_passes,0);assert.equal(checkout.n,0);
  assert.equal(requests.length,3);assert.deepEqual(requests[0].body,requests[1].body);
  if(process.env.MP_VIDEO_BROWSER_EVIDENCE){
   await writeFile(process.env.MP_VIDEO_BROWSER_EVIDENCE,JSON.stringify({transport:'Chromium -> loopback HTTP Gateway -> PostgreSQL',fixtures:['authenticated local session','Storage signer and two WebM clips'],chat_code:o.code,photo_decoded:true,access_status:{foreign:denied.status(),no_session:unsigned.status(),owner_refresh:renewal.status(),renewed_clip:binary.status()},foreign_signer_calls:0,owner_refresh_signer_calls:1,delivery_rows:[...ledger],verified_playback:['blue','green','green after reload','blue after reload'],grant_balance:balances.entitlements_jsonb.free_video_passes,checkouts:checkout.n,request_statuses:requests.map(r=>r.status)},null,2));
  }
 }finally{
  config.MEDIA_STORAGE_BASE_URL=oldBase;
  await browser?.close();await app.close();
 }
}
