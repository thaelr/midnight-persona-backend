import { config, maxCommerceAmount } from '../../config.js';
import { type PaymentProviderRegistry, normalizeDecimal } from '../../payments/providers.js';
import { WebError } from '../../web/types.js';
import type { WebCommerceQuote } from '../../web/commerceTypes.js';

export type Money = {amount:string;currency:string};
type TopupCurrency = 'USD' | 'RUB';
type TopupPackage = {base_credits:number;bonus_credits:number;total_credits:number;price:Money};
type TopupTariff = {
  currency:TopupCurrency;
  unit_minor:number;
  minor_digits:2;
  custom_rounding:'none'|'ceil_major';
  packages:TopupPackage[];
};
export const creditTopupSku = 'credit_topup';

export function photoPrice(required:number, plan:{amount_rub?:number|null;amount_crd?:number|null}):Money|null {
  const enabled = config.webCredits.enabled;
  const amount = required === 0 ? 0 : enabled ? plan.amount_crd : plan.amount_rub;
  return amount == null ? null : {amount:String(amount),currency:enabled?'CRD':'RUB'};
}

export function topupProviders(registry:PaymentProviderRegistry):string[] {
  return registry.list('web').filter(id=>id==='paymentwings' || Boolean(registry.get(id,'web').settlementScope));
}

function decimalAmount(minor:bigint):string {
  return normalizeDecimal(`${minor/100n}.${String(minor%100n).padStart(2,'0')}`);
}

export function topupCatalog(providers:string[], visible:readonly string[]=providers) {
  const cfg = config.webCredits;
  const quotes:Record<string,TopupTariff> = {};
  let max = cfg.topupMax;
  for (const name of providers) {
    if (!cfg.topupProviders.includes(name)) continue;
    if (name !== 'sbp' && name !== 'paymentwings' && name !== 'nowpayments') continue;
    const currency = name === 'sbp' ? 'RUB' : 'USD';
    const unit = cfg.customUnitMinor[currency];
    const maxMinor = BigInt(maxCommerceAmount) * (currency==='RUB'?100n:1n);
    const cap = Number(maxMinor / BigInt(unit));
    if (cap < cfg.topupMin) continue;
    max = Math.min(max,cap);
    quotes[name] = {currency,unit_minor:unit,minor_digits:2,custom_rounding:currency==='RUB'?'ceil_major':'none',
      packages:cfg.packages.map(pack=>({
        base_credits:pack.credits,bonus_credits:pack.bonus,total_credits:pack.credits+pack.bonus,
        price:{amount:decimalAmount(BigInt(pack[currency])),currency},
      }))};
  }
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
  const pack = tariff.packages.find(item=>item.base_credits===base);
  const units = BigInt(base) * BigInt(tariff.unit_minor);
  const amount = pack?.price.amount ?? (tariff.currency==='RUB' ? String((units+99n)/100n) : decimalAmount(units));
  return {kind:'credit_topup',sku:creditTopupSku,chat_id:null,chat_code:null,character_i:null,turn_no:0,scene_session_id:null,scene_turn_no:null,scene_mode:null,
    title:'Credits',description:'Midnight Persona credits',amount,currency:tariff.currency,amount_xtr:null,settlement:'external',
    ...(provider==='paymentwings'?{environment:config.webCredits.paymentWingsMode}:{}),
    payload:{base_credits:base,bonus_credits:pack?.bonus_credits??0,...(!pack?{unit_minor:tariff.unit_minor}:{}),
      amount_unit:tariff.currency==='RUB'?'major':'minor',...(provider==='paymentwings'?{fee_policy:config.webCredits.paymentWingsFeePolicy}:{})}};
}
export function invoiceAmount(quote:WebCommerceQuote):string {
  const amount = normalizeDecimal(quote.amount);
  if (quote.kind==='credit_topup' && quote.payload?.amount_unit==='minor' && quote.currency==='USD') {
    const [whole, fraction=''] = amount.split('.');
    if (fraction.length <= 2) {
      const minor = BigInt(whole!)*100n+BigInt(fraction.padEnd(2,'0'));
      if (minor>0n && minor<=BigInt(maxCommerceAmount)) return String(minor);
    }
  } else if (/^[1-9]\d*$/.test(amount) && BigInt(amount)<=BigInt(maxCommerceAmount)) return amount;
  throw new WebError(400,'invalid_order_amount');
}
