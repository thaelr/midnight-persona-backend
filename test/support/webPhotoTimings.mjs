import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';

// Runs inside the existing native Web browser fixture. Only the external Writer/Auth/Storage are synthetic.
export async function run({db,page,origin,o,expect},offer,priceCrd) {
 const count=Number(process.env.MP_PHOTO_SAMPLES??20);
 assert.ok(Number.isInteger(count)&&count>=2&&count<=20);
 const giftCount=process.env.MP_PHOTO_CREDITS_ONLY==='1'?0:count-1;
 const initial=await db`SELECT sum(amount)::int AS balance FROM app_private.credit_ledger WHERE user_id=${o.userId}`;
 assert.ok(initial[0].balance>=(count-giftCount)*priceCrd);
 const samples=[];
 await db`UPDATE public.users SET entitlements_jsonb=jsonb_build_object('free_photo_unlocks',${giftCount}::int) WHERE user_id=${o.userId}`;
 await page.goto(origin+'/#chats/'+o.code);
 const composer=page.getByRole('textbox'),locked=page.locator('.chat-photo-panel .chat-locked button');
 await expect(composer).toBeVisible();
 await page.evaluate(()=>performance.setResourceTimingBufferSize(8000));
 for(let i=1;i<=count;i++){
  const paid=i>giftCount, reply='Delivery sample '+i;
  const chatUrl=origin+'/web/chats/'+o.code;
  await composer.fill('Test delivery '+i);
  const ack=page.waitForResponse(r=>r.url()===chatUrl+'/messages'&&r.request().method()==='POST');
  await page.getByRole('button',{name:'Send message'}).click();
  const result=await ack; assert.equal(result.status(),202,await result.text());
  const op=(await result.json()).operation_id;
  await db`UPDATE public.chat_state SET current_turn_no=${i},scene_turn_no=${i} WHERE chat_id=${o.chatId}`;
  const {id}=await offer();
  // Observe the first rendered text/panel and the decoded image on the browser's single monotonic clock.
  await page.evaluate(({id,reply})=>{
   window.photoTiming={};
   const sample=window.photoTiming;
   function frame(now) {
    if(window.photoTiming!==sample)return;
    const panels=[...document.querySelectorAll('.chat-photo-panel')];
    const text=[...document.querySelectorAll('.chat-history p,.chat-photo-panel p,article p')].find(e=>e.textContent.trim()===reply);
    if(!sample.text && text)sample.text=now;
    if(!sample.offer && text && panels.some(e=>e.querySelector('.chat-locked button')))sample.offer=now;
    const img=document.querySelector('[data-photo-id="'+id+'"] img');
    if(img?.complete&&img.naturalWidth&&img.getBoundingClientRect().width>0){
     sample.rendered??=now;
     const box=img.getBoundingClientRect(),left=Math.max(0,box.left),right=Math.min(innerWidth,box.right);
     const top=Math.max(0,box.top),bottom=Math.min(innerHeight,box.bottom);
     if(right>left&&bottom>top&&!document.querySelector('[role="dialog"][aria-modal="true"],dialog[open]')&&
        document.elementFromPoint((left+right)/2,(top+bottom)/2)===img){
      sample.visible=now;return;
     }
    }
    requestAnimationFrame(frame);
   }
   requestAnimationFrame(frame);
  },{id,reply});
  await db.begin(async tx=>{
   await tx`INSERT INTO public.chat_turns(chat_id,scene_session_id,n,scene_turn_no,message_type,user_message,assistant_text)
    VALUES(${o.chatId},${o.scene},${i},${i},'text',${'Test delivery '+i},${reply})`;
   await tx`UPDATE app_private.web_operations SET status='completed' WHERE event_id=${op}::uuid`;
  });
  const commitAck=Date.now();
  await expect(page.getByText(reply,{exact:true}).first()).toBeVisible({timeout:22000});
  await expect(locked.last()).toBeVisible({timeout:18000});
  await locked.last().scrollIntoViewIfNeeded();
  await page.waitForFunction(()=>window.photoTiming.offer>0,{},{timeout:10000});
  // Use the click delivered to the page, not Playwright actionability waits.
  const clickMeasure=()=>page.evaluate(()=>{
   document.addEventListener('click',()=>{window.photoTiming.click=performance.now();},{once:true,capture:true});
  });
  const unlock=page.waitForResponse(r=>r.url().includes('/media/'+id+'/unlock')&&r.request().method()==='POST');
  await clickMeasure();await locked.last().click();
  const access=await unlock;
  if(paid){
   assert.equal(access.status(),402);
   const confirm=page.getByRole('dialog').getByRole('button',{name:/confirm purchase|pay.*credits|spend.*credit/i}).last();
   await expect(confirm).toBeVisible({timeout:10000});
   await clickMeasure();await confirm.click();
  }else assert.equal(access.status(),200,await access.text());
  await page.waitForFunction(()=>window.photoTiming.rendered>0,{},{timeout:20000});
  if(paid){
   try{
    await page.waitForFunction(()=>window.photoTiming.visible>0&&!document.querySelector('[role="dialog"][aria-modal="true"],dialog[open]'),{},{timeout:12000});
   }catch(error){
    const view=await page.evaluate(id=>{
     const img=document.querySelector('[data-photo-id="'+id+'"] img'),box=img?.getBoundingClientRect();
     return {decoded:Boolean(img?.naturalWidth),top:box?.top,bottom:box?.bottom,height:innerHeight,
      dialog:Boolean(document.querySelector('[role="dialog"][aria-modal="true"],dialog[open]'))};
    },id);
    throw new Error('Paid photo did not become visible in its panel: '+JSON.stringify(view),{cause:error});
   }
  }
  const timings=await page.evaluate(({commitAck,id,paid})=>{
   const sample=window.photoTiming,resources=performance.getEntriesByType('resource');
   const afterClick=resources.filter(e=>e.startTime>=sample.click-1);
   const response=afterClick.find(r=>new URL(r.name).pathname.endsWith(paid?'/commerce/purchases':'/media/'+id+'/unlock'));
   const img=resources.find(r=>r.initiatorType==='img'&&new URL(r.name).pathname.endsWith(id+'.png')&&r.startTime>=sample.click-1);
   if(!response||!img)throw Error('Missing Resource Timing entries for photo delivery');
   return {commitToText:sample.text-(commitAck-performance.timeOrigin),offerAndAnchorToPanel:sample.offer-(commitAck-performance.timeOrigin),
    clickToResponse:response.responseEnd-sample.click,responseToImage:img.startTime-response.responseEnd,
    imageToDisplay:sample.rendered-img.startTime,total:sample.rendered-sample.click,
    ...(paid?{clickToUnobscuredPhoto:sample.visible-sample.click}:{}),
    galleryReads:afterClick.filter(e=>new URL(e.name).pathname.endsWith('/media')&&e.startTime<sample.rendered).length,
    requestsToDisplay:afterClick.filter(e=>e.startTime<sample.rendered).length};
  },{commitAck,id,paid});
  samples.push({mode:paid?'credits':'specific_photo_gift',...timings});
  const output={transport:'Chromium / loopback Fastify / PostgreSQL, synthetic Auth, neutral SVG and committed synthetic Writer reply. Commit timings start when COMMIT returns to the fixture. Display is observed at animation frame.',samples};
  await writeFile(process.env.MP_PHOTO_BROWSER_EVIDENCE,JSON.stringify(output,null,2));
 }
 const [wallet]=await db`SELECT (SELECT sum(amount)::int FROM app_private.credit_ledger WHERE user_id=${o.userId}) AS balance,
  (SELECT count(*)::int FROM app_private.credit_ledger WHERE user_id=${o.userId} AND reason='spend') AS debits,
  entitlements_jsonb->>'free_photo_unlocks' AS gifts FROM public.users WHERE user_id=${o.userId}`;
 assert.deepEqual([wallet.balance,wallet.debits,wallet.gifts],[initial[0].balance-(count-giftCount)*priceCrd,count-giftCount,'0']);
 const rows=await db`SELECT count(*)::int AS n FROM public.chat_messages WHERE chat_id=${o.chatId}
  AND event_type IN ('media.photo.unlocked.free','media.photo.unlocked.paid','media.photo.unlocked.subscription','media.photo.unlocked.scene_pass')`;
 assert.equal(rows[0].n,count);
 const nearestRank=(xs,p)=>[...xs].sort((a,b)=>a-b)[Math.ceil(p*xs.length)-1];
 const summary=Object.fromEntries(Object.keys(samples[0]).filter(k=>k!=='mode').map(k=>[k,{median:nearestRank(samples.map(s=>s[k]),.5),p95:nearestRank(samples.map(s=>s[k]),.95)}]));
 await writeFile(process.env.MP_PHOTO_BROWSER_EVIDENCE,JSON.stringify({transport:'Real Chromium / loopback HTTP Gateway / PostgreSQL. Synthetic Auth, storage image, Writer commit. No production network. Timing in milliseconds; display at animation frame, no LLM or payment provider wait.',samples,summary,wallet,photoReceipts:rows[0].n},null,2));
}

