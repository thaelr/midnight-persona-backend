import { config } from '../../config.js';
import type { MediaActionPlan, MediaPromotion, MediaPhotoPlan, MediaSubscriptionPlan } from '../../config.js';
import { normalizeString } from '../../mediaCommerce/utils.js';

type InvoicePlan = {
  sku: string;
  amount_xtr: number;
  amount_rub?: number | null;
  amount_crd?: number | null;
  title: string;
  description: string;
  label: string;
  button_text: string;
};

export type PromotedInvoicePlan<T extends InvoicePlan> = T & {
  original_amount_xtr: number;
  final_amount_xtr: number;
  original_amount_rub: number | null;
  final_amount_rub: number | null;
  original_amount_crd: number | null;
  final_amount_crd: number | null;
  promo_key: string | null;
  promo_key_rub: string | null;
  promo_key_crd: string | null;
  promo_active: boolean;
  upgrade_full_amount_xtr?: number;
  upgrade_full_amount_rub?: number | null;
};

export class UnknownPhotoSkuError extends Error {
  readonly code = "unknown_photo_sku";

  constructor(readonly photoSku: string | null | undefined) {
    super(`No configured photo plan for SKU ${photoSku ?? "<missing>"}`);
    this.name = "UnknownPhotoSkuError";
  }
}

function isPromotionActive(promotion: MediaPromotion, nowMs: number): boolean {
  const startsAt = Date.parse(promotion.starts_at);
  const endsAt = Date.parse(promotion.ends_at);

  return Number.isFinite(startsAt)
    && Number.isFinite(endsAt)
    && startsAt <= nowMs
    && nowMs <= endsAt;
}

function resolvePromotionAmountForSku(promotion: MediaPromotion, normalizedSku: string) {
  return promotion.items.find(entry => normalizeString(entry.sku)?.toLowerCase() === normalizedSku);
}

export function resolvePromotionForSku(
  sku: string,
  promotions: MediaPromotion[] = config.MEDIA_PROMOTIONS_JSON,
  nowMs: number = Date.now(),
  upgrade = false,
) {
  const normalizedSku = normalizeString(sku)?.toLowerCase();
  if (!normalizedSku) return null;

  let matchedPromotion: (MediaPromotion['items'][number] & {promo_key:string}) | null = null;
  for (const promotion of promotions) {
    if (!isPromotionActive(promotion, nowMs)) continue;
    const item = resolvePromotionAmountForSku(promotion, normalizedSku);
    if (item && (upgrade ? item.scene_unlock_upgrade != null :
      item.promo_amount_xtr != null || item.promo_amount_rub != null || item.promo_amount_crd != null)) {
      matchedPromotion = {...item,promo_key:promotion.promo_key};
    }
  }
  return matchedPromotion;
}

export function applyPromotionToPlan<T extends InvoicePlan>(
  plan: T,
  promotions: MediaPromotion[] = config.MEDIA_PROMOTIONS_JSON,
  nowMs: number = Date.now(),
): PromotedInvoicePlan<T> {
  const originalAmount = Math.max(1, Math.trunc(plan.amount_xtr));
  const originalAmountRub =
    plan.amount_rub != null
      ? Math.max(1, Math.trunc(plan.amount_rub))
      : null;
  const originalAmountCrd = plan.amount_crd ?? null;
  const promotion = resolvePromotionForSku(plan.sku, promotions, nowMs);
  const finalAmount = promotion?.promo_amount_xtr ?? originalAmount;
  const finalAmountRub = originalAmountRub == null
    ? null
    : promotion?.promo_amount_rub ?? originalAmountRub;

  const finalAmountCrd = originalAmountCrd == null ? null : promotion?.promo_amount_crd ?? originalAmountCrd;
  return {
    ...plan,
    amount_crd: finalAmountCrd ?? undefined,
    amount_xtr: finalAmount,
    amount_rub: finalAmountRub,
    original_amount_xtr: originalAmount,
    final_amount_xtr: finalAmount,
    original_amount_rub: originalAmountRub,
    final_amount_rub: finalAmountRub,
    original_amount_crd: originalAmountCrd,
    final_amount_crd: finalAmountCrd,
    promo_key: promotion?.promo_amount_xtr != null ? promotion.promo_key : null,
    promo_key_rub: originalAmountRub != null && promotion?.promo_amount_rub != null ? promotion.promo_key : null,
    promo_key_crd: originalAmountCrd != null && promotion?.promo_amount_crd != null ? promotion.promo_key : null,
    promo_active: promotion?.promo_amount_xtr != null,
  };
}

export function resolvePhotoPlanBySku(
  photoSku: string | null | undefined,
): PromotedInvoicePlan<MediaPhotoPlan> | null {
  const normalizedSku = normalizeString(photoSku);
  if (!normalizedSku) {
    return null;
  }

  const plan = config.MEDIA_PHOTO_PLANS_JSON.find(
    (plan) => normalizeString(plan.sku) === normalizedSku,
  ) ?? null;

  return plan ? applyPromotionToPlan(plan) : null;
}

export function nominalSubscriptionPlan(sku:string|null|undefined) {
  return config.MEDIA_SUBSCRIPTION_PLANS_JSON.find(plan => plan.sku === sku);
}

export function resolveSubscriptionPlans(): Array<PromotedInvoicePlan<MediaSubscriptionPlan>> {
  return config.MEDIA_SUBSCRIPTION_PLANS_JSON.filter(plan=>config.MEDIA_VIDEO_ENABLED || plan.tier !== 'full').map((plan) => {
    const promoted = applyPromotionToPlan(plan);
    if (plan.tier !== 'full') return promoted;
    const multiplier = 1 - config.MEDIA_FULL_DISCOUNT_PERCENT / 100;
    return {...promoted,
      upgrade_full_amount_xtr: promoted.amount_xtr * multiplier,
      upgrade_full_amount_rub: promoted.amount_rub == null ? null : promoted.amount_rub * multiplier,
      amount_xtr: Math.max(1, Math.round(promoted.amount_xtr * multiplier)),
      final_amount_xtr: Math.max(1, Math.round(promoted.amount_xtr * multiplier)),
      amount_rub: promoted.amount_rub == null ? null : Math.max(1, Math.round(promoted.amount_rub * multiplier)),
      final_amount_rub: promoted.amount_rub == null ? null : Math.max(1, Math.round(promoted.amount_rub * multiplier)),
    };
  });
}

/** Round upward to the next integer ending in 9; preserve 9/19/... exactly.
 * Non-positive differences have no chargeable upgrade and are never silently charged. */
export function roundUpgradePrice(value: number): number {
  if (!Number.isFinite(value)) throw new Error('Upgrade price must be finite');
  if (value <= 0) return 0;
  return Math.max(9, Math.ceil((value - 9) / 10) * 10 + 9);
}

type UpgradePrices = {
  amount_xtr:number; amount_rub?:number|null; amount_crd?:number|null;
  original_amount_crd?:number|null; upgrade_full_amount_xtr?:number; upgrade_full_amount_rub?:number|null;
};

export function calculateFullUpgrade(
  discountedFull: UpgradePrices, nominalBase: UpgradePrices, discountPercent: number,
  creditDiscountPercent: number = config.mediaUpgradeCreditDiscountPercent,
) {
  for (const percent of [discountPercent,creditDiscountPercent]) {
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw new Error('Invalid upgrade discount');
  }
  const multiplier = 1 - discountPercent / 100;
  const creditMultiplier = BigInt(10000 - Math.round(creditDiscountPercent * 100));
  const creditUpgrade = (full:number|null|undefined) => {
    if (full == null || nominalBase.amount_crd == null) return null;
    const discounted = BigInt(full - nominalBase.amount_crd) * creditMultiplier;
    if (discounted <= 0n) return 0;
    // Ceil the exact CRD difference, then take the next integer ending in 9.
    const wholeCredits = (discounted + 9999n) / 10000n;
    return Number(wholeCredits / 10n * 10n + 9n);
  };
  return {
    amount_xtr: roundUpgradePrice(((discountedFull.upgrade_full_amount_xtr ?? discountedFull.amount_xtr) - nominalBase.amount_xtr) * multiplier),
    amount_rub: discountedFull.amount_rub == null || nominalBase.amount_rub == null ? null
      : roundUpgradePrice(((discountedFull.upgrade_full_amount_rub ?? discountedFull.amount_rub) - nominalBase.amount_rub) * multiplier),
    amount_crd: creditUpgrade(discountedFull.amount_crd),
    original_amount_crd: creditUpgrade(discountedFull.original_amount_crd ?? discountedFull.amount_crd),
  };
}

/**
 * Compare upgrade offers only within a currency. An offer wins when it costs
 * no more on every available rail and strictly less on at least one. An absent
 * price is not a zero-price quote.
 */
export function mergeBaseOrder():Record<string,number> {
  const full=resolveSubscriptionPlans().find(plan=>plan.tier==='full');
  if(!full)return {};
  const entries=config.MEDIA_SUBSCRIPTION_PLANS_JSON.filter(plan=>plan.tier!=='full').map(plan=>{
    const price=calculateFullUpgrade(full,plan,config.MEDIA_UPGRADE_DISCOUNT_PERCENT);
    return {sku:plan.sku,prices:[price.amount_crd,price.amount_rub,price.amount_xtr].map(value=>value!=null && value>0?value:null)};
  });
  type Entry=(typeof entries)[number];
  const dominates=(a:Entry,b:Entry)=>{
    let cheaper=false;
    for(let i=0;i<a.prices.length;i++){
      const left=a.prices[i],right=b.prices[i];
      if(right==null){if(left!=null)cheaper=true;continue;}
      if(left==null||left>right)return false;
      if(left<right)cheaper=true;
    }
    return cheaper;
  };
  const order:Record<string,number>=Object.create(null);
  let remaining=entries;
  for(let rank=0;remaining.length;rank++){
    const first=remaining.filter(a=>!remaining.some(b=>dominates(b,a)));
    for(const plan of first)order[plan.sku]=rank;
    remaining=remaining.filter(plan=>!(plan.sku in order));
  }
  return order;
}

export function resolveActionPlanByFeatureKey(
  featureKey: string | null | undefined,
): PromotedInvoicePlan<MediaActionPlan> | null {
  const normalizedFeatureKey = normalizeString(featureKey);
  if (!normalizedFeatureKey) {
    return null;
  }

  const plan = config.MEDIA_ACTION_PLANS_JSON.find(
    (plan) => normalizeString(plan.feature_key) === normalizedFeatureKey,
  ) ?? null;

  return plan ? applyPromotionToPlan(plan) : null;
}

export type VideoPassVariant = 'standard' | 'scene_unlock_upgrade';

export function resolveVideoPassPlan(paidSceneUnlockToken: string | null) {
  const plan = resolveActionPlanByFeatureKey('video_pass');
  if (!plan) return null;
  const prices = paidSceneUnlockToken ? plan.scene_unlock_upgrade : null;
  if (!prices) return {...plan, purchase_variant: 'standard' as const, discount_percent: 0, paid_scene_unlock_token: null};
  const discounted = (amount: number) => Math.max(1, Math.round(amount * (100 - prices.discount_percent) / 100));
  const amountXtr = discounted(prices.amount_xtr);
  const amountRub = prices.amount_rub === null ? null : discounted(prices.amount_rub);
  const promo = resolvePromotionForSku(plan.sku,undefined,undefined,true);
  const promoCrd = prices.amount_crd == null ? undefined : promo?.scene_unlock_upgrade?.promo_amount_crd;
  return {...plan, purchase_variant: 'scene_unlock_upgrade' as const, paid_scene_unlock_token: paidSceneUnlockToken,
    amount_xtr: amountXtr, final_amount_xtr: amountXtr, original_amount_xtr: prices.amount_xtr,
    amount_rub: amountRub, final_amount_rub: amountRub, original_amount_rub: prices.amount_rub,
    amount_crd: promoCrd??prices.amount_crd, final_amount_crd: promoCrd??prices.amount_crd??null, original_amount_crd: prices.amount_crd??null,
    discount_percent: prices.discount_percent, promo_key: null, promo_key_rub: null, promo_key_crd: promoCrd!=null?promo!.promo_key:null, promo_active: false};
}
