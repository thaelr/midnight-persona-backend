import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { WebCommerceService } from './commerce.js';
import { WebAuthError, type WebAuthenticator } from './auth.js';
import { WebError, InsufficientCreditsError, type WebIdentity, type WebRepositoryContract } from './types.js';
import { ProviderError } from '../payments/providers.js';

export type WebCommerceRoutesOptions={authenticator:WebAuthenticator;repository:WebRepositoryContract;commerce:WebCommerceService};
const chatCode=z.string().regex(/^c[a-z0-9]{7}$/);
const clientId=z.string().trim().min(1).max(128);
const providerId=z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const paymentAmount=z.object({amount:z.string().regex(/^(0|[1-9]\d{0,12})(\.\d{1,2})?$/),currency:z.enum(['RUB','USD','USDT'])}).strict();
const confirmation={
 settlement:z.enum(['credits','external']).optional(),
 expected_price:z.object({amount:z.string().regex(/^(0|[1-9]\d{0,12})(\.\d{1,2})?$/),currency:z.enum(['CRD','RUB','USD','USDT'])}).strict().optional(),
 expected_bonus_credits:z.number().int().nonnegative().safe().optional(),
 expected_scene_session_id:z.string().min(1).max(128).optional(),expected_variant:z.string().min(1).max(120).optional()
};
export function registerWebCommerceRoutes(app:FastifyInstance,options:WebCommerceRoutesOptions){
 const errors:Parameters<FastifyInstance['setErrorHandler']>[0]=(error,request,reply)=>{
  if(error instanceof InsufficientCreditsError)return reply.status(402).send({error:error.code,details:{required:error.required,current:error.current,shortfall:error.required-error.current}});
  if(error instanceof WebError||error instanceof WebAuthError||error instanceof ProviderError)return reply.status(error.statusCode).send({error:error.code});
  if(error instanceof z.ZodError)return reply.status(400).send({error:'invalid_request'});
  if(typeof error==='object'&&error!==null&&'statusCode' in error&&typeof error.statusCode==='number'&&[400,413,415].includes(error.statusCode))return reply.status(error.statusCode).send({error:'invalid_request'});
  request.log.error({request_id:request.id},'Web Commerce operation failed');return reply.status(500).send({error:'internal_error',request_id:request.id});
 };
 void app.register(async scope=>{
  scope.setErrorHandler(errors);
  const identities=new WeakMap<FastifyRequest,WebIdentity>();
  const users=new WeakMap<FastifyRequest,string>();
  const user=(r:FastifyRequest)=>{const id=users.get(r);if(!id)throw new WebError(401,'unauthorized');return id;};
  scope.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','no-store');reply.header('Vary','Authorization');
   const identity=await options.authenticator.verify(request.headers.authorization);
   const id=await options.repository.resolveIdentity(identity.auth_user_id,identity.verified_telegram_id);if(!id)throw new WebError(409,'bootstrap_required');users.set(request,id);identities.set(request,identity);
  });
  scope.get('/web/commerce/catalog',async request=>{const q=z.object({chat_code:chatCode.optional()}).strict().parse(request.query);return options.commerce.catalog(user(request),q.chat_code);});
  scope.get('/web/commerce/entitlements',async request=>options.commerce.entitlements(user(request),identities.get(request)));
  scope.get('/web/commerce/purchases',async request=>{
   const input=z.object({client_message_id:clientId}).strict().parse(request.query);
   return options.commerce.receiptByClient(user(request),input.client_message_id);
  });
  scope.post('/web/commerce/purchases',async(request,reply)=>{
   const input=z.object({client_message_id:clientId,chat_code:chatCode.optional(),...confirmation,topup_mode:z.enum(['package','custom']).optional(),topup_payment:paymentAmount.optional(),topup_credits:z.number().int().min(1).max(2147483647).optional(),sku:z.string().trim().min(1).max(120),provider:providerId.optional(),media_id:z.string().uuid().optional(),video_id:z.string().uuid().optional(),subscription_change:z.enum(['renew','upgrade']).optional()}).strict().parse(request.body);
   return reply.status(202).send(await options.commerce.purchase(user(request),input,identities.get(request)));
  });
  scope.get('/web/commerce/purchases/:purchase_id',async request=>{const p=z.object({purchase_id:z.string().uuid()}).strict().parse(request.params);return options.commerce.status(user(request),p.purchase_id);});
  scope.get('/web/chats/:chat_code/media',async request=>{const p=z.object({chat_code:chatCode}).strict().parse(request.params);return options.commerce.gallery(user(request),p.chat_code);});
  scope.get('/web/chats/:chat_code/media/:media_id/panel',async request=>{
   const p=z.object({chat_code:chatCode,media_id:z.string().uuid()}).strict().parse(request.params);
   const q=z.object({current_media_id:z.string().uuid().optional()}).strict().parse(request.query);
   return options.commerce.photoPanel(user(request),p.chat_code,p.media_id,q.current_media_id);
  });
  scope.post('/web/chats/:chat_code/media/:media_id/panel',async request=>{
   const p=z.object({chat_code:chatCode,media_id:z.string().uuid()}).strict().parse(request.params);
   const body=z.object({client_message_id:clientId,action:z.enum(['photo_prev','photo_next','photo_regen']),current_media_id:z.string().uuid().optional()}).strict().parse(request.body);
   return options.commerce.photoPanelAction(user(request),p.chat_code,p.media_id,body);
  });
  scope.get('/web/chats/:chat_code/media/:media_id/video',async request=>{
   const p=z.object({chat_code:chatCode,media_id:z.string().uuid()}).strict().parse(request.params);
   return options.commerce.videoAvailability(user(request),p.chat_code,p.media_id);
  });
  scope.post('/web/chats/:chat_code/media/:media_id/video',async(request,reply)=>{
   const p=z.object({chat_code:chatCode,media_id:z.string().uuid()}).strict().parse(request.params);
   const input=z.object({client_message_id:clientId,video_id:z.string().uuid().optional()}).strict().parse(request.body);
   return reply.status(202).send(await options.commerce.requestVideo(user(request),p.chat_code,p.media_id,input.client_message_id,input.video_id));
  });
  scope.get('/web/commerce/video-deliveries/:delivery_id',async request=>{
   const p=z.object({delivery_id:z.string().uuid()}).strict().parse(request.params);
   return options.commerce.videoAccess(user(request),p.delivery_id);
  });
  scope.post('/web/chats/:chat_code/media/:media_id/unlock',async(request,reply)=>{
   const p=z.object({chat_code:chatCode,media_id:z.string().uuid()}).strict().parse(request.params);
   const input=z.object({client_message_id:clientId,...confirmation,provider:providerId.optional()}).strict().parse(request.body);
   return reply.send(await options.commerce.unlock(user(request),p.chat_code,p.media_id,input,identities.get(request)));
  });
 });
 // Separate encapsulated scope: signatures verify the original JSON text. No bearer token here.
 void app.register(async scope=>{
  scope.setErrorHandler(errors);
  scope.removeContentTypeParser('application/json');
  scope.addContentTypeParser('application/json',{parseAs:'string',bodyLimit:65536},(_req,body,done)=>done(null,body));
  scope.post('/web/commerce/nowpayments/ipn',async request=>{
   if(typeof request.body!=='string')throw new WebError(400,'invalid_request');
   const sig=request.headers['x-nowpayments-sig'];
   if(Array.isArray(sig))throw new WebError(401,'invalid_signature');
   return options.commerce.notification('nowpayments',request.body,sig);
  });
  scope.post('/web/commerce/paymentwings/webhook',async request=>{
   if(typeof request.body!=='string')throw new WebError(400,'invalid_request');
   return options.commerce.notification('paymentwings',request.body,undefined);
  });
  scope.post('/web/commerce/sbp/webhook',async request=>{
   if(typeof request.body!=='string')throw new WebError(400,'invalid_request');
   const merchant=request.headers['x-merchantid'],secret=request.headers['x-secret'];
   if(typeof merchant!=='string'||typeof secret!=='string')throw new WebError(401,'invalid_sbp_credentials');
   return options.commerce.notification('sbp',request.body,JSON.stringify([merchant,secret]));
  });
 });
}
