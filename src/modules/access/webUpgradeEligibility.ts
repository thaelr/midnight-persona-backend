import {config} from '../../config.js';
import {calculateFullUpgrade,nominalSubscriptionPlan} from '../products/plans.js';

type SubscriptionState = {subscription_sku?:string|null; subscription_until?:string|null; full_active?:boolean; subscription_active?:boolean};
type UpgradePlan = Parameters<typeof calculateFullUpgrade>[0];

export function subscriptionIsActive(rights:SubscriptionState):boolean {
  return rights.subscription_active ?? Boolean(rights.subscription_until && Date.parse(rights.subscription_until) > Date.now());
}

export function activeSubscriptionPlan(rights:SubscriptionState) {
  return subscriptionIsActive(rights) ? nominalSubscriptionPlan(rights.subscription_sku) : undefined;
}

export function eligibleFullUpgrade(plan:UpgradePlan, tier:string|undefined, base:ReturnType<typeof activeSubscriptionPlan>, fullActive:boolean) {
  if (tier !== 'full' || fullActive || !base || base.tier === 'full') return null;
  return {...calculateFullUpgrade(plan,base,config.MEDIA_UPGRADE_DISCOUNT_PERCENT),base_sku:base.sku};
}

export function eligibleWebUpgrade(plan:UpgradePlan & {subscription_tier?:string}, rights:SubscriptionState) {
  return eligibleFullUpgrade(plan,plan.subscription_tier,activeSubscriptionPlan(rights),Boolean(rights.full_active));
}

export function baseConflictsWithFull(tier:unknown, fullActive:boolean):boolean {
  return tier !== 'full' && fullActive;
}
