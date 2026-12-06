import { config } from '../../config.js';

type VideoAccess = {full_active?: boolean; video_pass_active?: boolean};

export function hasVideoAccess(state: VideoAccess): boolean {
  return state.full_active === true || state.video_pass_active === true;
}

export function hasSceneAccess(state: VideoAccess & {
  subscription_active: boolean;
  scene_access_active?: boolean;
}): boolean {
  return state.subscription_active || state.scene_access_active === true || hasVideoAccess(state);
}

export function hasVideoGift(feature: string, state: {
  free_video_unlocks?: number;
  free_video_passes?: number;
}): boolean {
  return (feature === 'video_unlock' && (state.free_video_unlocks ?? 0) > 0)
    || (feature === 'video_pass' && (state.free_video_passes ?? 0) > 0);
}

export function calculateMediaPriceRequired(input: {
  subscription_active: boolean;
  scene_access_active?: boolean;
  source?: string;
  free_photos_today: number;
  base_price_xtr: number;
}): number {
  return hasSceneAccess(input)
    ? 0
    : !(input.source==='web' && config.webCredits.enabled) && input.free_photos_today < config.DAILY_FREE_LIMITS_JSON.photos
      ? 0
      : input.base_price_xtr;
}
