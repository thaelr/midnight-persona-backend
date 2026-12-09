import type { LoadedInvoiceToken, PaymentSource, PaidInvoiceToken } from '../../mediaCommerceTypes.js';
import { normalizeNonNegativeInteger, normalizePositiveInteger, normalizeString, isExpired, parseJsonObject } from '../../mediaCommerce/utils.js';
import { resolveActionPlanByFeatureKey } from '../products/plans.js';
import { MediaRepositoryContractError } from '../../mediaCommerceRepository/errors.js';
import { parseStrictJsonObject } from '../../mediaCommerceRepository/shared.js';
import { getMediaUxCopy } from '../../mediaLocalization.js';

const SUPPORTED_PAYMENT_ACTIONS = new Set([
  "subscription_payment",
  "photo_payment",
  "feature_payment",
]);

const SUPPORTED_PAYMENT_SOURCES = new Set(["stars", "sbp"]);

export const INVOICE_PAYLOAD_KIND = "invoice_payload";

export type PrecheckoutValidationResult = {
  ok: boolean;
  error: string | null;
  reason: string;
  action: ResolvedInvoiceAction | null;
};

export type ResolvedInvoiceAction =
  | {
    action_kind: "subscription_payment";
    payment_kind: "subscription";
    feature_key: null;
    subscription_days: number;
    subscription_sku: string | null;
  }
  | {
    action_kind: "photo_payment";
    payment_kind: "photo";
    feature_key: null;
    subscription_days: 0;
    subscription_sku: null;
  }
  | {
    action_kind: "feature_payment";
    payment_kind: "feature";
    feature_key: string;
    subscription_days: 0;
    subscription_sku: null;
  };

export function normalizePaymentActionKind(
  value: string | null | undefined,
): "subscription_payment" | "photo_payment" | "feature_payment" | null {
  const normalized = normalizeString(value);
  if (!normalized || !SUPPORTED_PAYMENT_ACTIONS.has(normalized)) {
    return null;
  }
  return normalized as "subscription_payment" | "photo_payment" | "feature_payment";
}

export function normalizeFeatureKey(
  value: string | null | undefined,
): string | null {
  const normalized = normalizeString(value);
  return normalized && resolveActionPlanByFeatureKey(normalized) ? normalized : null;
}

export function normalizeFeatureKeyValue(
  value: string | null | undefined,
): string | null {
  return normalizeString(value);
}

export function hasExpectedStarsPaymentDetails(
  invoice: LoadedInvoiceToken,
  currency: string | null | undefined,
  totalAmount: number | null | undefined,
): boolean {
  const expectedAmount = normalizePositiveInteger(invoice.amount);
  const actualAmount = normalizePositiveInteger(totalAmount);
  return (
    invoice.payment_source === 'stars'
    && invoice.currency === 'XTR'
    && normalizeString(currency) === 'XTR'
    && expectedAmount != null
    && actualAmount != null
    && actualAmount === expectedAmount
  );
}

export function normalizePaymentSource(
  value: string | null | undefined,
): PaymentSource | null {
  const normalized = normalizeString(value);
  if (!normalized || !SUPPORTED_PAYMENT_SOURCES.has(normalized)) {
    return null;
  }
  return normalized as PaymentSource;
}

export function invoiceSubscriptionTier(payload: Record<string, unknown> | null | undefined): 'base' | 'full' {
  return payload?.subscription_tier === 'full' ? 'full' : 'base';
}

function invoiceActionForKind(
  payload: Record<string, unknown>,
  actionKind: ResolvedInvoiceAction['action_kind'],
): ResolvedInvoiceAction | null {
  if (actionKind === "photo_payment") {
    return {
      action_kind: actionKind,
      payment_kind: "photo",
      feature_key: null,
      subscription_days: 0,
      subscription_sku: null,
    };
  }

  if (actionKind === "subscription_payment") {
    const subscriptionDays = normalizePositiveInteger(payload.subscription_days);
    if (!subscriptionDays) {
      return null;
    }

    return {
      action_kind: actionKind,
      payment_kind: "subscription",
      feature_key: null,
      subscription_days: subscriptionDays,
      subscription_sku: normalizeString(
        typeof payload.subscription_sku === "string"
          ? payload.subscription_sku
          : null,
      ),
    };
  }

  const featureKey = normalizeFeatureKey(
    typeof payload.feature_key === "string" ? payload.feature_key : null,
  );
  if (!featureKey) {
    return null;
  }

  return {
    action_kind: actionKind,
    payment_kind: "feature",
    feature_key: featureKey,
    subscription_days: 0,
    subscription_sku: null,
  };
}

export function resolveInvoiceActionResult(
  payload: Record<string, unknown>,
  rowActionKind: string | null | undefined,
): { action: ResolvedInvoiceAction | null; reason: string | null } {
  const rawPayloadActionKind = normalizeString(
    typeof payload.action_kind === "string" ? payload.action_kind : null,
  );
  const payloadActionKind = normalizePaymentActionKind(rawPayloadActionKind);
  const rowActionKindNormalized = normalizePaymentActionKind(rowActionKind);

  if (rawPayloadActionKind && !payloadActionKind) {
    return { action: null, reason: "invoice_action_kind_invalid" };
  }
  if (!rowActionKindNormalized) {
    return { action: null, reason: "invoice_action_kind_invalid" };
  }
  if (
    payloadActionKind
    && rowActionKindNormalized !== payloadActionKind
  ) {
    return { action: null, reason: "invoice_action_kind_mismatch" };
  }

  const action = invoiceActionForKind(payload, rowActionKindNormalized);
  if (!action) {
    if (rowActionKindNormalized === "feature_payment") {
      return { action: null, reason: "feature_key_invalid" };
    }
    return { action: null, reason: "invoice_action_kind_invalid" };
  }

  return { action, reason: null };
}

export function toPaidInvoiceToken(
  row: LoadedInvoiceToken,
): PaidInvoiceToken {
  const token = normalizeString(row.token);
  const chatId = normalizePositiveInteger(row.chat_id);
  if (!token || !chatId) {
    throw new MediaRepositoryContractError("toPaidInvoiceToken", {
      field: !token ? "token" : "chat_id",
      reason: "invalid",
    });
  }

  const status = normalizeString(row.status);
  if (status !== "paid") {
    throw new MediaRepositoryContractError("toPaidInvoiceToken", {
      field: "status",
      reason: "not_paid",
    });
  }

  return {
    token,
    kind: normalizeString(row.kind),
    chat_id: chatId,
    scene_session_id: normalizeString(row.scene_session_id),
    turn_no: normalizeNonNegativeInteger(row.turn_no),
    payload_json: parseStrictJsonObject(row.payload_json, "toPaidInvoiceToken"),
    ...(row.failure_reason ? {failure_reason:row.failure_reason} : {}),
    status,
    action_kind: normalizeString(row.action_kind),
    sku: normalizeString(row.sku),
    payment_source: normalizePaymentSource(row.payment_source),
    amount: normalizePositiveInteger(row.amount),
    currency:
      normalizeString(row.currency) === "RUB"
        ? "RUB"
        : normalizeString(row.currency) === "XTR"
          ? "XTR"
          : null,
    checkout_url: normalizeString(row.checkout_url),
    external_payment_id: normalizeString(row.external_payment_id),
    amount_xtr: normalizePositiveInteger(row.amount_xtr),
    telegram_invoice_message_id:
      normalizePositiveInteger(row.telegram_invoice_message_id) ?? null,
  };
}

export function validatePrecheckout(
  tokenRow: LoadedInvoiceToken | null | undefined,
  paymentCurrency: string | null | undefined,
  paymentTotalAmount: number | null | undefined,
): PrecheckoutValidationResult {
  const payload = parseJsonObject(tokenRow?.payload_json) ?? {};
  const actionResolution = resolveInvoiceActionResult(
    payload,
    tokenRow?.action_kind,
  );

  if (!tokenRow?.found || !tokenRow.token) {
    return {
      ok: false,
      error: getMediaUxCopy().payment_errors.stale,
      reason: "invoice_not_found",
      action: actionResolution.action,
    };
  }

  if (normalizeString(tokenRow.kind) !== INVOICE_PAYLOAD_KIND) {
    return {
      ok: false,
      error: getMediaUxCopy().payment_errors.stale,
      reason: "invoice_kind_invalid",
      action: actionResolution.action,
    };
  }

  if (actionResolution.reason != null) {
    return {
      ok: false,
      error: getMediaUxCopy().payment_errors.stale,
      reason: actionResolution.reason,
      action: actionResolution.action,
    };
  }

  if (isExpired(tokenRow.expires_at)) {
    return {
      ok: false,
      error: getMediaUxCopy().payment_errors.expired,
      reason: "invoice_expired",
      action: actionResolution.action,
    };
  }

  if (normalizeString(tokenRow.status) !== "invoice_sent") {
    return {
      ok: false,
      error: getMediaUxCopy().payment_errors.stale,
      reason: "invoice_status_invalid",
      action: actionResolution.action,
    };
  }

  if (
    !hasExpectedStarsPaymentDetails(
      tokenRow,
      normalizeString(paymentCurrency),
      normalizeNonNegativeInteger(paymentTotalAmount),
    )
  ) {
    return {
      ok: false,
      error: getMediaUxCopy().payment_errors.stale,
      reason: "payment_details_mismatch",
      action: actionResolution.action,
    };
  }

  return {
    ok: true,
    error: null,
    reason: "precheckout_allowed",
    action: actionResolution.action,
  };
}
