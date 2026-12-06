import {config} from '../../config.js';
import type {MediaRepository} from '../../mediaCommerce/repositoryContract.js';
import type {WebProductPlan} from '../../web/commerceTypes.js';
import {hasSceneAccess,hasVideoAccess,hasVideoGift} from '../access/actionEligibility.js';
import {resolveAbTestSelection} from '../experiments/selection.js';
import type {VideoCommerceRepository} from '../media/videoRepository.js';
import {applySubscriptionPlanOverrides,applySceneUnlockOverride} from './planOverrides.js';
import {resolveSubscriptionPlans,resolveActionPlanByFeatureKey,resolvePhotoPlanBySku,resolveVideoPassPlan} from './plans.js';

export async function resolveWebProductPlans(repository:MediaRepository,videos:VideoCommerceRepository,chatId:number|null):Promise<WebProductPlan[]> {
    const selection = chatId == null ? null : await resolveAbTestSelection(repository, chatId, 'subscription_offer');
    const params = selection?.params ?? {};
    const subscriptions = applySubscriptionPlanOverrides(resolveSubscriptionPlans(), params);
    const offer = config.MEDIA_VIDEO_ENABLED && chatId != null
      ? await videos.passOfferContext(chatId, null, 'web') : null;
    const scene = offer ?? (chatId!=null && config.MEDIA_ACTION_PLANS_JSON.some(p=>p.feature_key==='scene_unlock')
      ? await repository.loadSceneAccessStatus({chat_id:chatId,scene_session_id:null}) : null);
    const pass = offer?.available && !hasVideoAccess(offer)
      ? resolveVideoPassPlan(offer.paid_scene_unlock_token) : null;
    const actions = config.MEDIA_ACTION_PLANS_JSON.flatMap(item => {
      if (!config.MEDIA_VIDEO_ENABLED && ['video_unlock','video_pass'].includes(item.feature_key)) return [];
      if (item.feature_key === 'scene_unlock' && scene && hasSceneAccess(scene)) return [];
      if (item.feature_key === 'video_pass') {
        return pass ? [pass] : [];
      }
      const promoted = resolveActionPlanByFeatureKey(item.feature_key);
      const effective = item.feature_key === 'scene_unlock' ? applySceneUnlockOverride(promoted, params) : promoted;
      return effective ? [effective] : [];
    });
    const photos = config.MEDIA_PHOTO_PLANS_JSON.map(item => resolvePhotoPlanBySku(item.sku)!).filter(Boolean);
    const base = (p: typeof subscriptions[number] | typeof actions[number] | typeof photos[number]) => ({
      sku: p.sku, title: p.title, description: p.description, amount_xtr: p.amount_xtr,
      amount_rub: p.amount_rub ?? null, original_amount_rub: p.original_amount_rub, promo_key: p.promo_key,
      upgrade_full_amount_xtr: p.upgrade_full_amount_xtr,upgrade_full_amount_rub:p.upgrade_full_amount_rub,
    });
    return [
      ...subscriptions.map(p => ({...base(p),kind:'subscription' as const,show_in_panel:chatId!=null && !offer?.video_pass_active,subscription_days:p.days,subscription_tier:p.tier ?? 'base'})),
      ...photos.map(p => ({...base(p),kind:'photo' as const})),
      ...actions.map(p => ({...base(p),kind:'feature' as const,feature_key:p.feature_key,
        ...(p.feature_key==='video_pass'||p.feature_key==='video_unlock' ? {
          free_available:Boolean(offer?.available && hasVideoGift(p.feature_key,offer)),
        } : {}),
        ...(['scene_unlock','video_pass'].includes(p.feature_key) ? {duration_days:config.SCENE_ACCESS_DAYS,scene_session_id:scene?.scene_session_id??undefined,
          grant_cycle:(p.feature_key==='video_pass' ? offer?.video_pass_payment_token : scene?.scene_access_payment_token) ?? null} : {}),
        ...(p.feature_key === 'video_pass' && pass ? {
          purchase_variant: pass.purchase_variant,
          scene_session_id: offer?.scene_session_id ?? undefined,
          discount_percent: pass.discount_percent,
          paid_scene_unlock_token: pass.paid_scene_unlock_token,
        } : {})})),
    ];
}
