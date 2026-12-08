import { createHash } from 'node:crypto';
import type { VideoCommerceRepository } from '../media/videoRepository.js';
import { config } from '../../config.js';
import { isMaintenanceBlocked } from '../../maintenance.js';
import { INVOICE_PAYLOAD_KIND, invoiceSubscriptionTier, normalizeFeatureKeyValue, normalizePaymentActionKind, normalizePaymentSource, resolveInvoiceActionResult } from './paymentFlow.js';
import { isExpired, normalizePositiveInteger, normalizeString, parseJsonObject } from '../../mediaCommerce/utils.js';
import type { UpsertInvoiceTokenInput } from '../../mediaCommerceRepository/shared.js';
import type { StarsInvoiceClient } from '../../payments/stars.js';
import { normalizeSbpCheckoutUrl } from '../../payments/sbp.js';
import type { StoredInvoiceToken, LoadedInvoiceToken } from '../../mediaCommerceTypes.js';
import { MediaCommerceOperationError, runOperation, runRepositoryOperation } from '../../mediaCommerce/operations.js';
import type { OperationLogContext } from '../../mediaCommerce/operations.js';
import type { MediaRepository } from '../../mediaCommerce/repositoryContract.js';
import { videoInvoiceAllowed } from '../access/videoEligibility.js';
import { baseConflictsWithFull } from '../access/webUpgradeEligibility.js';

export function buildSbpGatewayCheckoutUrl(token: string): string {
  const baseUrl = normalizeString(config.GATEWAY_PUBLIC_URL);
  if (!baseUrl) {
    throw new MediaCommerceOperationError(
      "Gateway public URL is not configured",
      "payment.buildSbpGatewayCheckoutUrl",
      "sbp_gateway_url_missing",
    );
  }

  return `${baseUrl}/v1/pay/sbp/${encodeURIComponent(token)}`;
}

export const RETRYABLE_SBP_FAILURE_REASONS = new Set(["sbp_canceled", "sbp_expired"]);

export const MAX_SBP_SUCCESSOR_DEPTH = 8;

export function buildSbpRetryToken(predecessorToken: string): string {
  const hash = createHash("sha256")
    .update(["sbp_retry", predecessorToken].join("\u001f"))
    .digest("hex")
    .slice(0, 32);

  return `pay_retry_${hash}:sbp`;
}

export function isRetryableSbpCancellation(row: StoredInvoiceToken | LoadedInvoiceToken): boolean {
  return normalizePaymentSource(row.payment_source) === "sbp"
    && normalizeString(row.status) === "canceled"
    && RETRYABLE_SBP_FAILURE_REASONS.has(normalizeString(row.failure_reason) ?? "");
}

export function getSbpCheckoutEligibilityError(row: StoredInvoiceToken): string | null {
  if (normalizeString(row.kind) !== INVOICE_PAYLOAD_KIND) return "sbp_invoice_kind_invalid";
  if (normalizePaymentSource(row.payment_source) !== "sbp") return "sbp_payment_source_invalid";
  if (normalizeString(row.status) !== "invoice_sent") return "sbp_invoice_status_invalid";
  if (!normalizePaymentActionKind(row.action_kind)) return "sbp_invoice_action_invalid";
  if (row.currency !== "RUB" || normalizePositiveInteger(row.amount) == null) return "sbp_invoice_not_payable";

  if (isExpired(row.expires_at)) {
    return "sbp_invoice_expired";
  }
  return null;
}

export function getInvoicePurchaseId(row: StoredInvoiceToken | LoadedInvoiceToken): string | null {
  const payload = parseJsonObject(row.payload_json) ?? {};
  return normalizeString(
    typeof payload.idempotency_key === "string" ? payload.idempotency_key : null,
  );
}

export function getInvoiceFeatureKey(row: StoredInvoiceToken | LoadedInvoiceToken): string | null {
  const payload = parseJsonObject(row.payload_json) ?? {};
  return normalizeFeatureKeyValue(
    typeof payload.feature_key === "string" ? payload.feature_key : null,
  );
}

export function buildPurchaseGroupKey(row: StoredInvoiceToken): string | null {
  const purchaseId = getInvoicePurchaseId(row);
  const sku = normalizeString(row.sku);
  if (!purchaseId || !sku) return null;
  return `${purchaseId}\u001f${sku}`;
}

export async function upsertCurrentPaymentAttempts(repository: MediaRepository, inputs: UpsertInvoiceTokenInput[], operationPrefix: string): Promise<StoredInvoiceToken[]> {
  return runRepositoryOperation(
    `${operationPrefix}.upsertInvoiceTokens`,
    {chat_id:null, payment_kind:null, sku:null, invoice_status:null},
    () => repository.upsertInvoiceTokens(inputs.filter(row=>row.payment_source==='stars')),
  );
}

async function legacySbpContextIsPayable(repository: MediaRepository, videos: VideoCommerceRepository, row: StoredInvoiceToken,
    operationPrefix: string,
  ): Promise<boolean> {
    const payload = parseJsonObject(row.payload_json) ?? {};
    const actionResolution = resolveInvoiceActionResult(payload, row.action_kind);
    const action = actionResolution.action;
    if (!action) return false;

    if (action.payment_kind === "subscription") {
      const offerId = normalizeString(
        typeof payload.idempotency_key === "string" ? payload.idempotency_key : null,
      );
      if (!offerId) return false;
      const activeOfferId = await runRepositoryOperation(
        `${operationPrefix}.loadActiveSubscriptionOfferId`,
        {
          chat_id: row.chat_id,
          payment_kind: action.payment_kind,
          sku: normalizeString(row.sku),
          invoice_status: normalizeString(row.status),
        },
        () => repository.loadActiveSubscriptionOfferId(row.chat_id, row.merged_base_invoice ? undefined : invoiceSubscriptionTier(payload)),
      );
      return activeOfferId === offerId;
    }

    const sceneSessionId = normalizeString(row.scene_session_id)
      ?? normalizeString(
        typeof payload.scene_session_id === "string" ? payload.scene_session_id : null,
      );
    if (!sceneSessionId) return true;

    const sceneStatus = await runRepositoryOperation(
      `${operationPrefix}.loadSceneAccessStatus`,
      {
        chat_id: row.chat_id,
        payment_kind: action.payment_kind,
        sku: normalizeString(row.sku),
        invoice_status: normalizeString(row.status),
      },
      () => repository.loadSceneAccessStatus({
        chat_id: row.chat_id,
        scene_session_id: sceneSessionId,
      }),
    );

    if(!sceneStatus?.scene_is_active || normalizeString(sceneStatus.active_scene_session_id)!==sceneSessionId)return false;
    if(action.feature_key==='video_unlock'||action.feature_key==='video_pass')return videoInvoiceAllowed(videos, row.chat_id,sceneSessionId,action.feature_key,payload);
    if(action.feature_key==='scene_unlock')return !sceneStatus.subscription_active && !sceneStatus.scene_access_active;
    return true;
  }

async function loadExistingSbpAttempt(repository: MediaRepository, row: StoredInvoiceToken,
    operationPrefix: string,
  ): Promise<StoredInvoiceToken> {
    let current = row;
    const visited = new Set<string>();

    for (let depth = 0; depth < MAX_SBP_SUCCESSOR_DEPTH; depth += 1) {
      if (visited.has(current.token)) {
        throw new MediaCommerceOperationError(
          "SBP retry chain contains a cycle",
          `${operationPrefix}.resolveRetryChain`,
          "sbp_retry_chain_corrupt",
        );
      }
      visited.add(current.token);

      if (!isRetryableSbpCancellation(current)) {
        return current;
      }

      const successorToken = buildSbpRetryToken(current.token);
      const [existing] = await runRepositoryOperation(
        `${operationPrefix}.loadSbpSuccessor`,
        {
          chat_id: current.chat_id,
          payment_kind: normalizeString(current.action_kind),
          sku: normalizeString(current.sku),
          invoice_status: normalizeString(current.status),
        },
        () => repository.loadStoredInvoiceTokens([successorToken]),
      );
      if (existing) {
        if (existing.token !== successorToken || existing.chat_id !== current.chat_id ||
            existing.payment_source !== "sbp" || existing.sku !== current.sku || existing.action_kind !== current.action_kind ||
            existing.amount !== current.amount || existing.currency !== current.currency ||
            existing.scene_session_id !== current.scene_session_id || getInvoicePurchaseId(existing) !== getInvoicePurchaseId(current)) {
          throw new MediaCommerceOperationError("Mismatched legacy SBP successor", `${operationPrefix}.loadSbpSuccessor`, "sbp_retry_chain_corrupt");
        }
        current = existing;
        continue;
      }

      return current;
    }

    throw new MediaCommerceOperationError(
      "SBP retry chain is too deep",
      `${operationPrefix}.resolveRetryChain`,
      "sbp_retry_chain_corrupt",
    );
  }

export async function ensureStarsInvoiceLink(repository: MediaRepository, starsClient: StarsInvoiceClient, row: StoredInvoiceToken,
    operationPrefix: string,
  ): Promise<StoredInvoiceToken> {
    const existingLink =
      normalizeString(row.checkout_url)
      ?? normalizeString(row.invoice_link);
    if (existingLink) {
      return {
        ...row,
        checkout_url: existingLink,
        invoice_link: existingLink,
      };
    }

    const token = normalizeString(row.token);
    const chatId = normalizePositiveInteger(row.chat_id);
    const payload = normalizeString(row.telegram_invoice_payload);
    const amountXtr = normalizePositiveInteger(row.amount_xtr);
    const title = normalizeString(row.invoice_title);
    const description = normalizeString(row.invoice_description);
    const label = normalizeString(row.invoice_label);

    if (!token || !chatId || !payload || !amountXtr || !title || !description || !label) {
      throw new MediaCommerceOperationError(
        "Stored invoice row is incomplete",
        `${operationPrefix}.createInvoiceLink`,
        "stars_invoice_creation_failed",
      );
    }

    const context = {
      chat_id: chatId,
      payment_kind: normalizeString(row.action_kind),
      sku: normalizeString(row.sku),
      amount_xtr: amountXtr,
      title,
      label,
      invoice_status: normalizeString(row.status),
    };
    const created = await runOperation(
      `${operationPrefix}.createInvoiceLink`,
      context,
      () => starsClient.createStarsInvoice({
        title,
        description,
        payload,
        label,
        amount_xtr: amountXtr,
      }),
    );

    await runRepositoryOperation(
      `${operationPrefix}.storeInvoiceLink`,
      context,
      () => repository.storeInvoiceLinks([{
        token,
        chat_id: chatId,
        invoice_link: created.invoice_link,
        checkout_url: created.invoice_link,
        external_payment_id: null,
      }]),
    );

    return {
      ...row,
      checkout_url: created.invoice_link,
      invoice_link: created.invoice_link,
    };
  }

export async function resolveSbpCheckout(repository: MediaRepository, videos: VideoCommerceRepository, tokenInput: string): Promise<string> {
    const token = normalizeString(tokenInput);
    if (!token) {
      throw new MediaCommerceOperationError(
        "SBP invoice token is required",
        "sbpRedirect.loadInvoiceToken",
        "sbp_invoice_not_found",
      );
    }

    const rows = await runRepositoryOperation(
      "sbpRedirect.loadInvoiceToken",
      {
        chat_id: null,
        payment_kind: null,
        sku: null,
        invoice_status: null,
      },
      () => repository.loadStoredInvoiceTokens([token]),
    );
    const row = rows.find((candidate) => candidate.token === token);

    if (!row) {
      throw new MediaCommerceOperationError(
        "SBP invoice token was not found",
        "sbpRedirect.loadInvoiceToken",
        "sbp_invoice_not_found",
      );
    }
    if (isMaintenanceBlocked(row.chat_id)) {
      throw new MediaCommerceOperationError(
        "SBP checkout is unavailable during maintenance",
        "sbpRedirect.validateMaintenanceAccess",
        "maintenance_mode",
      );
    }
    const resolvedRow = await loadExistingSbpAttempt(repository, row, "sbpRedirect");
    const eligibilityError = getSbpCheckoutEligibilityError(resolvedRow);
    if (eligibilityError) {
      throw new MediaCommerceOperationError(
        "Invoice token is not eligible for SBP checkout",
        "sbpRedirect.validateCheckoutEligibility",
        eligibilityError,
      );
    }

    const payload=parseJsonObject(resolvedRow.payload_json)??{};
    if (resolveInvoiceActionResult(payload, resolvedRow.action_kind).action?.payment_kind === 'subscription' &&
        invoiceSubscriptionTier(payload) === 'base') {
      const rights = await runRepositoryOperation('sbpRedirect.loadSceneAccessStatus', {
        chat_id: resolvedRow.chat_id, payment_kind: 'subscription', sku: resolvedRow.sku, invoice_status: resolvedRow.status,
      }, () => repository.loadSceneAccessStatus({chat_id: resolvedRow.chat_id, scene_session_id: null}));
      if (!resolvedRow.merged_base_invoice && baseConflictsWithFull('base', rights?.full_active === true)) {
        throw new MediaCommerceOperationError('Base is unavailable during Full', 'sbpRedirect.validateCheckoutEligibility', 'sbp_invoice_not_payable');
      }
    }
    if(['video_unlock','video_pass','scene_unlock'].includes(String(payload.feature_key)) &&
      !await legacySbpContextIsPayable(repository, videos, resolvedRow,'sbpRedirect')){
      throw new MediaCommerceOperationError('Product is no longer available','sbpRedirect.validateCheckoutEligibility','sbp_invoice_not_payable');
    }
    // Reopen an existing provider order. A legacy token alone never creates a new charge.
    const checkoutUrl = normalizeSbpCheckoutUrl(resolvedRow.checkout_url);
    if (!normalizeString(resolvedRow.external_payment_id) || !checkoutUrl) {
      throw new MediaCommerceOperationError("An existing SBP provider order is required","sbpRedirect.validateCheckoutEligibility","sbp_invoice_not_payable");
    }
    return checkoutUrl;
  }

export async function prepareRenderablePaymentRows(repository: MediaRepository, starsClient: StarsInvoiceClient, rows: StoredInvoiceToken[],
    operationPrefix: string,
  ): Promise<StoredInvoiceToken[]> {
    const prepared: StoredInvoiceToken[] = [];
    for (const row of rows) {
      if (row.payment_source === 'stars' && row.status === 'invoice_sent') {
        prepared.push(await ensureStarsInvoiceLink(repository, starsClient, row, operationPrefix));
      }
    }
    return prepared;
  }
