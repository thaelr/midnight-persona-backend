import { config } from '../config.js';
import { MediaCommerceDecisionService } from '../application/mediaCommerceDecision.js';
import { MediaCommerceRepository } from '../application/mediaCommerceRepository.js';
import { NowPaymentsProvider } from '../payments/nowpayments.js';
import { PaymentWingsProvider } from '../payments/paymentwings.js';
import { PaymentProviderRegistry, SbpProvider, StarsProvider } from '../payments/providers.js';
import { SbpPaymentAdapter } from '../payments/sbp.js';
import { TelegramStarsPaymentAdapter } from '../payments/stars.js';
import { WebCommerceService } from './commerce.js';
import { WebCommerceRepository } from '../modules/commerce/webPurchaseRepository.js';
import type { WebRepositoryContract } from './types.js';
import type { LocalizationService } from '../localization.js';

export function createWebCommerce(accounts:WebRepositoryContract,localization:LocalizationService){
 const providers=new PaymentProviderRegistry([new StarsProvider(new TelegramStarsPaymentAdapter())]);
 if(config.SBP_ENABLED)providers.register(new SbpProvider(new SbpPaymentAdapter(),{merchantId:config.SBP_MERCHANT_ID!,secret:config.SBP_API_SECRET!},config.SBP_API_BASE_URL));
 if(config.PAYMENTWINGS_ENABLED || config.PAYMENTWINGS_SANDBOX_WEBHOOK_KEY || config.PAYMENTWINGS_LIVE_WEBHOOK_KEY){
  providers.register(new PaymentWingsProvider({
   mode:config.PAYMENTWINGS_MODE,enabled:config.PAYMENTWINGS_ENABLED,timeoutMs:config.PAYMENTWINGS_TIMEOUT_MS,
   webhookKeys:{sandbox:config.PAYMENTWINGS_SANDBOX_WEBHOOK_KEY,live:config.PAYMENTWINGS_LIVE_WEBHOOK_KEY},
   publicKey:config.PAYMENTWINGS_SANDBOX_PUBLIC_KEY,privateKey:config.PAYMENTWINGS_SANDBOX_PRIVATE_KEY,
   webhookUrl:config.PAYMENTWINGS_WEBHOOK_URL,successUrl:config.PAYMENTWINGS_SUCCESS_URL,
   cancelUrl:config.PAYMENTWINGS_CANCEL_URL,feePolicy:config.webCredits.paymentWingsFeePolicy,
  }));
 }
 if(config.NOWPAYMENTS_ENABLED)providers.register(new NowPaymentsProvider({apiKey:config.NOWPAYMENTS_API_KEY!,ipnSecret:config.NOWPAYMENTS_IPN_SECRET!,callbackUrl:config.NOWPAYMENTS_IPN_URL!,successUrl:config.NOWPAYMENTS_SUCCESS_URL!,cancelUrl:config.NOWPAYMENTS_CANCEL_URL!,apiBaseUrl:config.NOWPAYMENTS_API_BASE_URL,timeoutMs:config.NOWPAYMENTS_TIMEOUT_MS}));
 return new WebCommerceService(
  new WebCommerceRepository(),
  providers,
  new MediaCommerceDecisionService(new MediaCommerceRepository(),undefined,undefined,undefined,undefined,localization),
  accounts,
  localization,
 );
}
