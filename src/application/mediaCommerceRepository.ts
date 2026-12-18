import { loadAccountLanguage } from '../modules/accounts/mediaAccountLanguage.js';
import { authorizeDailyPhoto } from '../modules/access/dailyPhoto.js';
import { FAST_SESSION_SQL, loadChatMessageQuota } from '../modules/access/messageQuota.js';
import { recordAbTestDelivered } from '../modules/experiments/deliveredEvent.js';
import { loadAbTestAssignment, storeAbTestAssignment } from '../modules/experiments/experimentRepository.js';
import { activateSubscription, activateSceneAccess, loadSceneAccessStatus, loadFreeCredits, redeemFreeFastSceneSkip, redeemFreeSceneUnlock, redeemFreePhotoUnlock } from '../modules/access/accessRepository.js';
import { sql } from '../db.js';
import { config } from '../config.js';
import type { AbTestAssignment } from '../modules/experiments/abTesting.js';
import type { InteractionTokenRow, LoadedCallbackToken, LoadedInvoiceToken, MediaContext, MediaFinalizeResult, FreeActionRedeemResult, FreeCredits, MediaOfferStats, PaidInvoiceToken, StoredInvoiceToken } from '../mediaCommerceTypes.js';
import { MediaCatalogRepository } from '../modules/media/catalogRepository.js';
import { MediaEventRepository } from '../modules/media/mediaEventRepository.js';
import { MediaPaymentRepository } from '../modules/commerce/paymentRepository.js';
import type { ActivateSubscriptionInput, ActivateSceneAccessInput, FinalizeFreePhotoUnlockInput, LoadMediaContextInput, LoadOfferStatsInput, MediaCatalogPhoto, MarkInvoicePaidInput, QueryClient, RecordAbTestDeliveredInput, RecordSbpProviderEventInput, SceneAccessStatus, SceneAccessStatusInput, SbpCheckoutCreationClaim, StorePanelInput, StorePhotoEventInput, StorePrecheckoutResultInput, UpsertInvoiceTokenBatchInput, UpsertInvoiceTokenInput } from '../mediaCommerceRepository/shared.js';
import { MediaInteractionTokenRepository } from '../modules/commerce/tokenRepository.js';
import { debitTelegramCredits, getTelegramCreditState, pendingTelegramCreditFulfillments, type TelegramCreditIntent } from '../modules/commerce/telegramCreditPurchase.js';

export class MediaCommerceRepository {
  private readonly query: QueryClient;

  private readonly catalogRepository: MediaCatalogRepository;

  private readonly tokenRepository: MediaInteractionTokenRepository;

  private readonly paymentRepository: MediaPaymentRepository;

  private readonly mediaEventRepository: MediaEventRepository;

  readonly authorizeDailyPhoto: (chatId: number, scene: string, token: string, uuid: string, messageId: number) => Promise<{ mode: "subscription" | "nav" | "scene_pass" | "free" | null; dispatchBy: string | undefined }>;

  readonly loadAccountLanguage: (chatId: number | null, sourceUserId: number | null) => Promise<string>;

  constructor(query: QueryClient = sql) {
    this.query = query;
    this.loadAccountLanguage = loadAccountLanguage.bind(null, query);
    this.authorizeDailyPhoto = authorizeDailyPhoto.bind(null, query);
    this.catalogRepository = new MediaCatalogRepository(query);
    this.tokenRepository = new MediaInteractionTokenRepository(query);
    this.paymentRepository = new MediaPaymentRepository(query);
    this.mediaEventRepository = new MediaEventRepository(query);
  }

  async loadOfferStats(input: LoadOfferStatsInput): Promise<MediaOfferStats> {
    return this.catalogRepository.loadOfferStats(input);
  }

  getTelegramCreditState(chatId: number, telegramId: number) {
    return getTelegramCreditState(this.query, chatId, telegramId);
  }

  async claimTelegramCreditTopupHint(telegramUserId: number): Promise<boolean> {
    const [row] = await this.query<{ shown_count: number }[]>`
      INSERT INTO app_private.telegram_credit_topup_hint AS hint (telegram_user_id, shown_count)
      VALUES (${telegramUserId}, 1)
      ON CONFLICT (telegram_user_id) DO UPDATE
      SET shown_count = hint.shown_count + 1
      WHERE hint.shown_count < 3
      RETURNING shown_count
    `;
    return row != null;
  }

  debitTelegramCredits(input: TelegramCreditIntent) {
    return debitTelegramCredits(this.query, input);
  }

  async hasCompetingCreditPayment(token: string): Promise<boolean> {
    const [row] = await this.query<{ conflict: boolean }[]>`
      SELECT app_private.competing_credit_payment(${token}::text) AS conflict`;
    return row?.conflict === true;
  }

  pendingTelegramCreditFulfillments(limit = 50) {
    return pendingTelegramCreditFulfillments(this.query, limit);
  }

  loadTelegramMessageQuota(userId: string, chatId: number) {
    return loadChatMessageQuota(this.query, userId, chatId, config.BUSINESS_TIME_ZONE, config.DAILY_FREE_LIMITS_JSON.messages);
  }

  async getTelegramWebContinuationUrl(chatId: number, userId: string | null): Promise<string | null> {
    if (!userId || !config.WEB_PUBLIC_ORIGIN) return null;
    // The handoff promises a higher Web limit. Fast has the same cap in both
    // channels, including when the user returns to the original offer.
    const [chat] = await this.query.unsafe<{chat_code:string}[]>(`
      SELECT c.chat_code FROM public.chat_state c
      WHERE c.chat_id=$1 AND c.user_id=$2 AND c.character_i IS NOT NULL AND c.is_active
        AND NOT EXISTS (
          SELECT 1 FROM public.chat_scene_sessions s
          WHERE s.chat_id=c.chat_id AND s.scene_session_id=c.active_scene_session_id AND ${FAST_SESSION_SQL}
        )
    `, [chatId, userId]);
    if (!chat || !/^c[a-z0-9]{7}$/.test(chat.chat_code)) return null;
    const url = new URL(config.WEB_PUBLIC_ORIGIN);
    url.searchParams.set('entry','telegram');
    url.searchParams.set('chat',chat.chat_code);
    return url.href;
  }

  async upsertCallbackTokens(tokenRows: InteractionTokenRow[]): Promise<number> {
    return this.tokenRepository.upsertCallbackTokens(tokenRows);
  }

  async upsertInvoiceToken(
    input: UpsertInvoiceTokenInput,
  ): Promise<StoredInvoiceToken | null> {
    return this.tokenRepository.upsertInvoiceToken(input);
  }

  async upsertInvoiceTokens(
    inputs: UpsertInvoiceTokenBatchInput,
  ): Promise<StoredInvoiceToken[]> {
    return this.tokenRepository.upsertInvoiceTokens(inputs);
  }

  async loadCallbackToken(
    token: string | null,
    chatId: number | null,
  ): Promise<LoadedCallbackToken | null> {
    return this.tokenRepository.loadCallbackToken(token, chatId);
  }

  async loadCallbackTokens(
    tokens: string[],
    chatId: number | null,
  ): Promise<LoadedCallbackToken[]> {
    return this.tokenRepository.loadCallbackTokens(tokens, chatId);
  }

  async loadMediaContext(input: LoadMediaContextInput): Promise<MediaContext> {
    return this.catalogRepository.loadMediaContext(input);
  }

  async loadPhotoByUuid(uuid: string): Promise<MediaCatalogPhoto | null> {
    return this.catalogRepository.loadPhotoByUuid(uuid);
  }

  async storePanel(input: StorePanelInput): Promise<MediaFinalizeResult> {
    return this.mediaEventRepository.storePanel(input);
  }

  async loadInvoiceToken(
    token: string | null,
    chatId: number | null,
  ): Promise<LoadedInvoiceToken | null> {
    return this.tokenRepository.loadInvoiceToken(token, chatId);
  }

  async loadInvoiceTokenByExternalPaymentId(
    externalPaymentId: string | null,
  ): Promise<LoadedInvoiceToken | null> {
    return this.tokenRepository.loadInvoiceTokenByExternalPaymentId(
      externalPaymentId,
    );
  }

  async storePrecheckoutResult(input: StorePrecheckoutResultInput): Promise<void> {
    return this.paymentRepository.storePrecheckoutResult(input);
  }

  async markInvoicePaid(input: MarkInvoicePaidInput): Promise<PaidInvoiceToken | null> {
    return this.paymentRepository.markInvoicePaid(input);
  }

  async activateSubscription(
    input: ActivateSubscriptionInput,
  ): Promise<number> {
    return activateSubscription(this.query, input);
  }

  async activateSceneAccess(
    input: ActivateSceneAccessInput,
  ): Promise<number> {
    return activateSceneAccess(this.query, input);
  }

  async loadSceneAccessStatus(
    input: SceneAccessStatusInput,
  ): Promise<SceneAccessStatus | null> {
    return loadSceneAccessStatus(this.query, input);
  }

  async loadFreeCredits(chatId: number): Promise<FreeCredits | null> {
    return loadFreeCredits(this.query, chatId);
  }

  async redeemFreeFastSceneSkip(
    token: string | null,
    chatId: number | null,
  ): Promise<FreeActionRedeemResult | null> {
    return redeemFreeFastSceneSkip(this.query, token, chatId);
  }

  async redeemFreeSceneUnlock(
    token: string | null,
    chatId: number | null,
  ): Promise<FreeActionRedeemResult | null> {
    return redeemFreeSceneUnlock(this.query, token, chatId);
  }

  async redeemFreePhotoUnlock(
    token: string | null,
    chatId: number | null,
  ): Promise<FreeActionRedeemResult | null> {
    return redeemFreePhotoUnlock(this.query, token, chatId);
  }

  async storePhotoEvent(input: StorePhotoEventInput): Promise<MediaFinalizeResult> {
    return this.mediaEventRepository.storePhotoEvent(input);
  }

  async finalizeFreePhotoUnlock(
    input: FinalizeFreePhotoUnlockInput,
  ): Promise<MediaFinalizeResult> {
    return this.mediaEventRepository.finalizeFreePhotoUnlock(input);
  }

  async storeInvoiceLinks(
    items: Array<{
      token: string;
      chat_id: number;
      invoice_link?: string | null;
      checkout_url?: string | null;
      external_payment_id?: string | null;
      expires_at?: string | null;
    }>,
  ): Promise<number> {
    return this.tokenRepository.storeInvoiceLinks(items);
  }

  async claimSbpCheckoutCreation(
    token: string | null,
    chatId: number | null,
  ): Promise<SbpCheckoutCreationClaim | null> {
    return this.tokenRepository.claimSbpCheckoutCreation(token, chatId);
  }

  async releaseSbpCheckoutCreation(
    token: string | null,
    chatId: number | null,
  ): Promise<number> {
    return this.tokenRepository.releaseSbpCheckoutCreation(token, chatId);
  }

  async markSbpCheckoutCreationUncertain(token: string, chatId: number): Promise<number> {
    return this.tokenRepository.markSbpCheckoutCreationUncertain(token, chatId);
  }

  async markSbpInvoiceCanceled(externalPaymentId: string): Promise<number> {
    return this.paymentRepository.markSbpInvoiceCanceled(externalPaymentId);
  }

  async markSbpInvoiceExpired(token: string, chatId: number): Promise<number> {
    return this.paymentRepository.markSbpInvoiceExpired(token, chatId);
  }

  async recordSbpStatusConflict(
    externalPaymentId: string,
    providerStatus: string,
  ): Promise<number> {
    return this.paymentRepository.recordSbpStatusConflict(externalPaymentId, providerStatus);
  }

  async recordSbpProviderEvent(input: RecordSbpProviderEventInput): Promise<number> {
    return this.paymentRepository.recordSbpProviderEvent(input);
  }

  async loadStoredInvoiceTokens(tokens: string[]): Promise<StoredInvoiceToken[]> {
    return this.tokenRepository.loadStoredInvoiceTokens(tokens);
  }

  async loadActiveSubscriptionOfferId(chatId: number, tier?: 'base' | 'full'): Promise<string | null> {
    return this.tokenRepository.loadActiveSubscriptionOfferId(chatId, tier);
  }

  async loadAbTestAssignment(
    chatId: number,
    assignmentKey: string,
  ): Promise<AbTestAssignment | null> {
    return loadAbTestAssignment(this.query, chatId, assignmentKey);
  }

  async storeAbTestAssignment(
    chatId: number,
    assignmentKey: string,
    assignment: AbTestAssignment,
  ): Promise<AbTestAssignment | null> {
    return storeAbTestAssignment(this.query, 
      chatId,
      assignmentKey,
      assignment,
    );
  }

  async recordAbTestDelivered(
    input: RecordAbTestDeliveredInput,
  ): Promise<number> {
    return recordAbTestDelivered(this.query, input);
  }

  async storeSubscriptionOfferMessageId(
    tokens: string[],
    chatId: number,
    offerMessageId: number,
    source: 'invoice' | 'credit' = 'invoice',
  ): Promise<number> {
    if (source === 'credit') return this.tokenRepository.storeCreditOfferMessageId(tokens,chatId,offerMessageId);
    return this.tokenRepository.storeSubscriptionOfferMessageId(
      tokens,
      chatId,
      offerMessageId,
    );
  }

  async clearActiveSubscriptionOffer(
    chatId: number,
    offerId: string | null,
  ): Promise<number> {
    return this.tokenRepository.clearActiveSubscriptionOffer(chatId, offerId);
  }
}
