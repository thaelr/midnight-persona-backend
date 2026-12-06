import type { SbpPaymentClient } from "./sbp.js";
import type { StarsInvoiceClient } from "./stars.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { parseProviderJson } from "./providerJson.js";

export type PaymentPlatform = "telegram" | "web";
export type ProviderCreateInput = {
  order_id: string;
  attempt_id: string;
  amount: string;
  currency: string;
  description: string;
  purpose?: "credit_topup" | "subscription";
  environment?: "sandbox" | "live";
  fee_policy?: { buyer_pays_fees: boolean; merchant_pays_gw_fees: boolean };
  chat_id?: number;
  user_id?:string;
  telegram_invoice?: { title: string; label: string; payload: string };
};
export type ProviderCheckout = {
  external_id: string;
  external_kind: "invoice" | "payment";
  checkout_url: string;
  expires_at: string | null;
  provider_request_id?: string;
};
export type ProviderPayment = {
  provider: string;
  order_id: string | null;
  external_payment_id: string;
  external_invoice_id: string | null;
  status: "pending" | "paid" | "partial" | "failed" | "expired" | "refunded" | "review";
  price_amount: string;
  price_currency: string;
  pay_amount: string | null;
  paid_amount: string | null;
  pay_currency: string | null;
  raw_status: string;
  attempt_id?: string;
  refund_event?: { id: string; status: "Succeeded" | "Declined"; amount: string; cumulative_amount?: string };
};
export interface PaymentProvider {
  readonly id: string;
  readonly platforms: readonly PaymentPlatform[];
  readonly checkoutEnabled?: boolean;
  readonly settlementScope?: string;
  create(input: ProviderCreateInput): Promise<ProviderCheckout>;
  getStatus?(paymentId: string, expected?: ProviderCreateInput): Promise<ProviderPayment>;
  verifyNotification?(rawBody: string, signature: string | undefined): ProviderPayment;
  observeNotification?(rawBody: string): { external_id: string; environment: "sandbox" | "live" };
}
export class ProviderError extends Error {
  constructor(readonly code: string, readonly outcome: "definite_failure" | "ambiguous", readonly statusCode = 502) {
    super(code);
  }
}

/** Decimal strings stay decimal strings in storage and comparison. */
export function normalizeDecimal(value: string | number): string {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || text.length > 160) throw new ProviderError("invalid_amount", "definite_failure", 400);
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(text);
  if (!match) throw new ProviderError("invalid_amount", "definite_failure", 400);
  const integer = match[1]!;
  const fraction = match[2] ?? "";
  const exponent = Number(match[3] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 80) throw new ProviderError("invalid_amount", "definite_failure", 400);
  const digits = integer + fraction;
  const point = integer.length + exponent;
  let whole: string;
  let decimal: string;
  if (point <= 0) { whole = "0"; decimal = "0".repeat(-point) + digits; }
  else if (point >= digits.length) { whole = digits + "0".repeat(point - digits.length); decimal = ""; }
  else { whole = digits.slice(0, point); decimal = digits.slice(point); }
  whole = whole.replace(/^0+(?=\d)/u, "");
  decimal = decimal.replace(/0+$/u, "");
  if (whole.length > 80 || decimal.length > 80) throw new ProviderError("invalid_amount", "definite_failure", 400);
  return decimal ? `${whole}.${decimal}` : whole;
}
export function compareDecimals(left: string, right: string): -1 | 0 | 1 {
  const [li, lf = ""] = normalizeDecimal(left).split(".");
  const [ri, rf = ""] = normalizeDecimal(right).split(".");
  const scale = Math.max(lf.length, rf.length);
  const l = BigInt(li! + lf.padEnd(scale, "0"));
  const r = BigInt(ri! + rf.padEnd(scale, "0"));
  return l < r ? -1 : l > r ? 1 : 0;
}
function positiveSafeInteger(value: string): number {
  const decimal = normalizeDecimal(value);
  const number = Number(decimal);
  if (decimal.includes(".") || !Number.isSafeInteger(number) || number <= 0) throw new ProviderError("invalid_amount", "definite_failure", 400);
  return number;
}

function plategaPayment(id: string, attempt: string, rawStatus: string, principal: string): ProviderPayment {
  const states: Record<string, ProviderPayment["status"]> = {
    CONFIRMED: "paid", PENDING: "pending", CANCELED: "failed", CHARGEBACKED: "refunded",
    PARTIALLY_REFUNDED: "review", DISPUTED: "review",
  };
  if (!Object.hasOwn(states, rawStatus)) throw new ProviderError("unknown_sbp_status", "definite_failure", 400);
  const amount = normalizeDecimal(principal);
  positiveSafeInteger(amount);
  return {
    provider: "sbp", order_id: null, attempt_id: attempt, external_payment_id: id, external_invoice_id: null,
    status: states[rawStatus]!, raw_status: rawStatus, price_amount: amount, price_currency: "RUB",
    pay_currency: "RUB", pay_amount: amount, paid_amount: rawStatus === "CONFIRMED" ? amount : null,
  };
}

/** Registry knows platforms and adapters, never SKUs or fulfillment rules. */
export class PaymentProviderRegistry {
  private readonly providers = new Map<string, PaymentProvider>();
  constructor(providers: PaymentProvider[] = []) { for (const provider of providers) this.register(provider); }
  register(provider: PaymentProvider): void {
    if (!/^[a-z][a-z0-9_]{0,31}$/u.test(provider.id) || this.providers.has(provider.id)) throw new Error("Invalid or duplicate payment provider");
    this.providers.set(provider.id, provider);
  }
  get(id: string, platform?: PaymentPlatform): PaymentProvider {
    const provider = this.providers.get(id);
    if (!provider || (platform != null && !provider.platforms.includes(platform))) throw new ProviderError("payment_provider_unavailable", "definite_failure", 400);
    return provider;
  }
  list(platform: PaymentPlatform): string[] { return [...this.providers.values()].filter((provider) => provider.checkoutEnabled !== false && provider.platforms.includes(platform)).map((provider) => provider.id); }
}

/** Compatibility facade; Stars payment confirmation continues through verified Telegram ingress. */
export class StarsProvider implements PaymentProvider {
  readonly id = "stars";
  readonly platforms = ["telegram"] as const;
  constructor(private readonly client: StarsInvoiceClient) {}
  async create(input: ProviderCreateInput): Promise<ProviderCheckout> {
    if (input.currency.toUpperCase() !== "XTR" || !input.telegram_invoice) throw new ProviderError("invalid_stars_context", "definite_failure", 400);
    const invoice = await this.client.createStarsInvoice({
      title: input.telegram_invoice.title, description: input.description,
      payload: input.telegram_invoice.payload, label: input.telegram_invoice.label,
      amount_xtr: positiveSafeInteger(input.amount),
    });
    return { external_id: input.telegram_invoice.payload, external_kind: "invoice", checkout_url: invoice.invoice_link, expires_at: null };
  }
}

/** Uses the existing Platega transport, retaining integer RUB and old checkout semantics. */
export class SbpProvider implements PaymentProvider {
  readonly id = "sbp";
  readonly platforms = ["web"] as const;
  readonly settlementScope?: string;
  constructor(private readonly client: SbpPaymentClient,
    private readonly callbackAuth?: { merchantId: string; secret: string }, apiBase?: string | null) {
    if (!callbackAuth?.merchantId || !callbackAuth.secret || !apiBase || !URL.canParse(apiBase)) return;
    const url = new URL(apiBase);
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) {
      const base = url.href.replace(/\/+$/u, "");
      this.settlementScope=createHash("sha256").update(JSON.stringify([this.id,base,callbackAuth.merchantId])).digest("hex");
    }
  }
  async create(input: ProviderCreateInput): Promise<ProviderCheckout> {
    if (input.currency.toUpperCase() !== "RUB" || !(Number.isSafeInteger(input.chat_id)&&input.chat_id!>0)&&!(input.chat_id==null&&/^[a-z0-9]{8}$/u.test(input.user_id??''))) throw new ProviderError("invalid_sbp_context", "definite_failure", 400);
    const result = await this.client.createPayment({
      token: input.attempt_id, ...(input.chat_id==null?{}:{chat_id:input.chat_id}), description: input.description,
      amount_rub: positiveSafeInteger(input.amount), metadata: { order_id: input.order_id, attempt_id: input.attempt_id,...(input.chat_id==null?{accountUserId:input.user_id}:{}) },
    });
    return { external_id: result.external_payment_id, external_kind: "payment", checkout_url: result.checkout_url, expires_at: result.provider_expires_at };
  }
  async getStatus(paymentId: string, expected?: ProviderCreateInput): Promise<ProviderPayment> {
    if (!expected || expected.currency.toUpperCase() !== "RUB") throw new ProviderError("status_context_required", "definite_failure", 400);
    // The legacy status-only response does not contain independent proof of principal.
    if (expected.purpose === "credit_topup") {
      let details: Awaited<ReturnType<NonNullable<SbpPaymentClient["getTransactionDetails"]>>>;
      try { details = await this.client.getTransactionDetails?.(paymentId) ?? null; }
      catch { throw new ProviderError("provider_payment_proof_required", "ambiguous"); }
      if (!details || details.id !== paymentId || details.attempt !== expected.attempt_id || details.currency !== "RUB"
          || compareDecimals(details.amount, expected.amount) !== 0) throw new ProviderError("provider_payment_proof_required", "ambiguous");
      return { ...plategaPayment(paymentId, details.attempt, details.status, details.amount), order_id: expected.order_id };
    }
    if (!this.client.getTransactionStatus) throw new ProviderError("status_context_required", "definite_failure", 400);
    const status = await this.client.getTransactionStatus(paymentId);
    if (!status) throw new ProviderError("payment_status_unavailable", "ambiguous");
    const amount = normalizeDecimal(expected.amount);
    return {
      provider: this.id, order_id: expected.order_id, external_payment_id: paymentId, external_invoice_id: null,
      status: status === "CONFIRMED" ? "paid" : status === "CANCELED" ? "failed" : status === "CHARGEBACKED" ? "refunded" : "pending",
      price_amount: amount, price_currency: "RUB", pay_amount: amount,
      paid_amount: status === "CONFIRMED" ? amount : null, pay_currency: "RUB", raw_status: status,
    };
  }

  verifyNotification(raw: string, credentials: string | undefined): ProviderPayment {
    if (!this.callbackAuth || !credentials) throw new ProviderError("invalid_sbp_credentials", "definite_failure", 401);
    const wanted = JSON.stringify([this.callbackAuth.merchantId, this.callbackAuth.secret]);
    const digest = (s: string) => createHash("sha256").update(s).digest();
    if (!timingSafeEqual(digest(credentials), digest(wanted))) throw new ProviderError("invalid_sbp_credentials", "definite_failure", 401);
    const parsed = parseProviderJson(raw);
    const { id, amount, currency, status, paymentMethod, payload, refundId, refundStatus } = parsed.object;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id) || currency !== "RUB" || paymentMethod !== 2
        || typeof payload !== "string" || !payload || payload.length > 256
        || typeof status !== "string" || (typeof amount !== "number" && typeof amount !== "string")) {
      throw new ProviderError("invalid_sbp_notification", "definite_failure", 400);
    }
    const payment = plategaPayment(id, payload, status, typeof amount === "number" ? parsed.rawFields.get("amount")! : amount);
    if (["refundId", "refundAmount", "refundedAmount", "refundableAmount", "refundStatus"].some(key => parsed.rawFields.has(key))) {
      if (typeof refundId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(refundId)
          || (refundStatus !== "Succeeded" && refundStatus !== "Declined") || typeof parsed.object.refundAmount !== "number") {
        throw new ProviderError("invalid_sbp_refund", "definite_failure", 400);
      }
      const refunded = normalizeDecimal(parsed.rawFields.get("refundAmount")!);
      const total = parsed.rawFields.has("refundedAmount") ? normalizeDecimal(parsed.rawFields.get("refundedAmount")!) : undefined;
      if (compareDecimals(refunded, "0") <= 0 || compareDecimals(refunded, payment.price_amount) > 0
          || total != null && compareDecimals(total, payment.price_amount) > 0) throw new ProviderError("invalid_sbp_refund", "definite_failure", 400);
      payment.refund_event = { id: refundId, status: refundStatus, amount: refunded, cumulative_amount: total };
      // A refused or partial refund cannot authorize credit reversal or a fresh grant.
      if (status !== "CHARGEBACKED" || refundStatus !== "Succeeded" || compareDecimals(total ?? refunded, payment.price_amount) !== 0) {
        payment.status = "review";
        payment.paid_amount = null;
      }
    }
    return payment;
  }
}
