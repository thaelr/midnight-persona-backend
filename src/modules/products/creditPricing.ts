import { config } from '../../config.js';
import { type PaymentProviderRegistry, normalizeDecimal } from '../../payments/providers.js';
import { WebError } from '../../web/types.js';
import type { WebCommerceQuote } from '../../web/commerceTypes.js';

const maxTokenAmount = 2147483647;
export type Money = {amount:string;currency:string};
export type TopupTariff = {currency:string;unit_minor:number;minor_digits:number;bonus_percent:number};
export const creditTopupSku = 'credit_topup';

export function creditPrice(rub:number|null):number|null {
  if (rub == null) return null;
  const price = rub * config.webCredits.creditsPerRub;
  return Number.isSafeInteger(price) && price > 0 && price <= maxTokenAmount ? price : null;
}
export function photoPrice(required:number, rub:number|null):Money|null {
  const enabled = config.webCredits.enabled;
  const price = required === 0 ? 0 : enabled ? creditPrice(rub) : rub;
  return price == null ? null : {amount:String(price),currency:enabled?'CRD':'RUB'};
}
export function topupProviders(registry:PaymentProviderRegistry):string[] {
  return registry.list('web').filter(id=>id==='paymentwings' || Boolean(registry.get(id,'web').settlementScope));
}
export function topupCatalog(providers:string[], visible:readonly string[]=providers) {
  const cfg = config.webCredits;
  const quotes:Record<string,TopupTariff> = {};
  for (const name of providers) {
    if (!cfg.topupProviders.includes(name)) continue;
    const rub = name === 'sbp';
    if (!rub && name !== 'paymentwings' && name !== 'nowpayments') continue;
    const unit = rub ? cfg.rubUnitMinor : cfg.usdUnitMinor;
    if (!unit || (rub && unit % 100 !== 0)) continue;
    const invoiceUnitsPerCredit=rub?unit/100:unit;
    if(BigInt(cfg.topupMin)*BigInt(invoiceUnitsPerCredit)>BigInt(maxTokenAmount))continue;
    quotes[name] = {currency:rub?'RUB':'USD',unit_minor:unit,minor_digits:2,bonus_percent:cfg.bonusPercent};
  }
  // Each advertised quantity must fit every listed rail's integer invoice token.
  const bonusBound=Number(BigInt(maxTokenAmount)*100n/(100n+BigInt(cfg.bonusPercent)));
  const max = Math.min(cfg.topupMax,bonusBound,...Object.values(quotes).map(t=>Math.floor(maxTokenAmount/(t.currency==='RUB'?t.unit_minor/100:t.unit_minor))));
  if (max < cfg.topupMin) return {sku:creditTopupSku,min_base:cfg.topupMin,max_base:cfg.topupMax,registration_reward:cfg.registrationReward,quotes:{} as Record<string,TopupTariff>};
  // The same safe range applies to explicit requests and to every displayed locale.
  const visibleQuotes:Record<string,TopupTariff> = {};
  for (const id of visible) {
    if (Object.hasOwn(quotes,id)) visibleQuotes[id] = quotes[id]!;
  }
  return {sku:creditTopupSku,min_base:cfg.topupMin,max_base:max,registration_reward:cfg.registrationReward,quotes:visibleQuotes};
}
export function topupQuote(base:number|undefined, provider:string|undefined, providers:string[]):WebCommerceQuote {
  const menu = topupCatalog(providers);
  const tariff = provider && Object.hasOwn(menu.quotes,provider) ? menu.quotes[provider] : null;
  if (!tariff) throw new WebError(400,'payment_method_unavailable');
  if (base == null || !Number.isSafeInteger(base) || base < menu.min_base || base > menu.max_base) throw new WebError(400,'invalid_topup_quantity');
  const minor = BigInt(base)*BigInt(tariff.unit_minor);
  const amount = normalizeDecimal(String(minor/100n)+'.'+String(minor%100n).padStart(2,'0'));
  const bonus = Number(BigInt(base)*BigInt(tariff.bonus_percent)/100n);
  return {kind:'credit_topup',sku:creditTopupSku,chat_id:null,chat_code:null,character_i:null,turn_no:0,scene_session_id:null,scene_turn_no:null,scene_mode:null,
    title:'Credits',description:'Midnight Persona credits',amount,currency:tariff.currency,amount_xtr:null,settlement:'external',
    ...(provider==='paymentwings'?{environment:config.webCredits.paymentWingsMode}:{}),
    payload:{base_credits:base,bonus_credits:bonus,unit_minor:tariff.unit_minor,bonus_percent:tariff.bonus_percent,
      amount_unit:tariff.currency==='RUB'?'major':'minor',...(provider==='paymentwings'?{fee_policy:config.webCredits.paymentWingsFeePolicy}:{})}};
}
export function invoiceAmount(quote:WebCommerceQuote):string {
  const amount = normalizeDecimal(quote.amount);
  if (quote.kind==='credit_topup' && quote.payload?.amount_unit==='minor' && quote.currency==='USD') {
    const [whole, fraction=''] = amount.split('.');
    if (fraction.length <= 2) {
      const minor = BigInt(whole!)*100n+BigInt(fraction.padEnd(2,'0'));
      if (minor>0n && minor<=BigInt(maxTokenAmount)) return String(minor);
    }
  } else if (/^[1-9]\d*$/.test(amount) && BigInt(amount)<=BigInt(maxTokenAmount)) return amount;
  throw new WebError(400,'invalid_order_amount');
}
