import { config, maxCommerceAmount } from '../../config.js';
import { type PaymentProviderRegistry, normalizeDecimal } from '../../payments/providers.js';
import { WebError } from '../../web/types.js';
import type { WebCommerceQuote } from '../../web/commerceTypes.js';

export type Money = {amount:string;currency:string};
type TopupCurrency = 'USD' | 'RUB' | 'USDT';
export type TopupMode = 'package'|'custom';
type TopupPackage = {base_credits:number;bonus_credits:number;total_credits:number;price:Money};
type TopupTariff = {
  currency:TopupCurrency;
  unit_minor:number;
  minor_digits:2;
  custom_rounding:'none'|'ceil_major';
  packages:TopupPackage[];
  checkout_modes:TopupMode[];
  min_payment:Money;
  max_payment:Money;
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
    const currency = name==='sbp'?'RUB':name==='nowpayments'?'USDT':'USD';
    const unit = cfg.customUnitMinor[currency];
    const maxMinor = BigInt(maxCommerceAmount) * (currency==='RUB'?100n:1n);
    const cap = Number(maxMinor / BigInt(unit));
    if (cap < cfg.topupMin) continue;
    max = Math.min(max,cap);
    const minPayment=BigInt(cfg.minimumPaymentMinor[name]);
    const budget=BigInt(Math.min(cfg.topupMax,cap))*BigInt(unit);
    const maxPayment=currency==='RUB'?budget/100n*100n:budget;
    const checkoutModes:TopupMode[]=maxPayment>=minPayment?['package','custom']:['package'];
    quotes[name] = {currency,unit_minor:unit,minor_digits:2,custom_rounding:currency==='RUB'?'ceil_major':'none',
      checkout_modes:checkoutModes,min_payment:{amount:decimalAmount(minPayment),currency},
      max_payment:{amount:decimalAmount(maxPayment),currency},
      packages:cfg.packages.map(pack=>({
        base_credits:pack.credits,bonus_credits:pack.bonus,total_credits:pack.credits+pack.bonus,
        price:{amount:decimalAmount(BigInt(currency==='USDT'?pack.USD:pack[currency])),currency},
      }))};
  }
  const visibleQuotes:Record<string,TopupTariff> = {};
  for (const id of visible) {
    if (Object.hasOwn(quotes,id)) visibleQuotes[id] = quotes[id]!;
  }
  return {sku:creditTopupSku,min_base:cfg.topupMin,max_base:max,registration_reward:cfg.registrationReward,quotes:visibleQuotes};
}

export function topupQuote(base:number|undefined, provider:string|undefined, providers:string[],
  mode?:TopupMode, payment?:Money):WebCommerceQuote {
  const menu = topupCatalog(providers);
  const tariff = provider && Object.hasOwn(menu.quotes,provider) ? menu.quotes[provider] : null;
  if (!tariff || (mode && !tariff.checkout_modes.includes(mode))) throw new WebError(400,'payment_method_unavailable');
  const legacyCrypto=!mode && tariff.currency==='USDT';
  const currency=legacyCrypto?'USD':tariff.currency;
  const unitMinor=legacyCrypto?config.webCredits.customUnitMinor.USD:tariff.unit_minor;
  const units = BigInt(unitMinor);
  const minor = (value:string) => {
    if(!/^(0|[1-9]\d{0,12})(\.\d{1,2})?$/.test(value))throw new WebError(400,'invalid_topup_amount');
    const [whole, fraction='']=value.split('.');
    return BigInt(whole!)*100n+BigInt(fraction.padEnd(2,'0'));
  };
  let amount:string, bonus=0;
  if (mode==='custom') {
    if (base!=null || !payment || payment.currency!==tariff.currency) throw new WebError(400,'invalid_topup');
    const paid=minor(payment.amount);
    if (paid < minor(tariff.min_payment.amount) || paid > minor(tariff.max_payment.amount) ||
      (tariff.currency==='RUB' && paid%100n!==0n)) throw new WebError(400,'invalid_topup_amount');
    base=Number((paid+units-1n)/units);
    amount=decimalAmount(paid);
  } else {
    if(legacyCrypto && base!=null && Number.isSafeInteger(base) && BigInt(base)*units>BigInt(maxCommerceAmount)) throw new WebError(400,'invalid_topup_quantity');
    if (payment || base==null || !Number.isSafeInteger(base) || base<menu.min_base || base>menu.max_base)
      throw new WebError(400,'invalid_topup_quantity');
    const pack=tariff.packages.find(item=>item.base_credits===base);
    if (mode==='package' && !pack) throw new WebError(400,'invalid_topup_quantity');
    const total=BigInt(base)*units;
    amount=pack?.price.amount??(tariff.currency==='RUB'?String((total+99n)/100n):decimalAmount(total));
    bonus=pack?.bonus_credits??0;
  }
  return {kind:'credit_topup',sku:creditTopupSku,chat_id:null,chat_code:null,character_i:null,turn_no:0,scene_session_id:null,scene_turn_no:null,scene_mode:null,
    title:'Credits',description:'Midnight Persona credits',amount,currency,amount_xtr:null,settlement:'external',
    ...(provider==='paymentwings'?{environment:config.webCredits.paymentWingsMode}:{}),
    payload:{base_credits:base,bonus_credits:bonus,...(mode?{topup_mode:mode}:{}),unit_minor:unitMinor,
      amount_unit:tariff.currency==='RUB'?'major':'minor',...(provider==='paymentwings'?{fee_policy:config.webCredits.paymentWingsFeePolicy}:{})}};
}
export function invoiceAmount(quote:WebCommerceQuote):string {
  const amount = normalizeDecimal(quote.amount);
  if (quote.kind==='credit_topup' && quote.payload?.amount_unit==='minor' && (quote.currency==='USD'||quote.currency==='USDT')) {
    const [whole, fraction=''] = amount.split('.');
    if (fraction.length <= 2) {
      const minor = BigInt(whole!)*100n+BigInt(fraction.padEnd(2,'0'));
      if (minor>0n && minor<=BigInt(maxCommerceAmount)) return String(minor);
    }
  } else if (/^[1-9]\d*$/.test(amount) && BigInt(amount)<=BigInt(maxCommerceAmount)) return amount;
  throw new WebError(400,'invalid_order_amount');
}
