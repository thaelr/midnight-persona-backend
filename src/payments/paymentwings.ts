import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { parseProviderJson } from "./providerJson.js";
import { normalizeDecimal, ProviderError, type PaymentProvider, type ProviderCheckout, type ProviderCreateInput } from "./providers.js";

type Mode = "sandbox" | "live";
type FeePolicy = NonNullable<ProviderCreateInput["fee_policy"]>;
export type PaymentWingsOptions = {
  mode: Mode;
  enabled: boolean;
  webhookKeys: Partial<Record<Mode, string>>;
  publicKey?: string;
  privateKey?: string;
  webhookUrl?: string;
  successUrl?: string;
  cancelUrl?: string;
  feePolicy: FeePolicy;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
};
const api = "https://api.paymentwings.com";
const transactionId = z.string().regex(/^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|TRN_[A-Za-z0-9]{1,64})$/iu);
const event = z.object({
  txn: transactionId, timestamp: z.number().int().positive().safe(),
  signature: z.string().regex(/^[0-9a-f]{32}$/iu), status: z.string().min(1).max(64),
  metadata: z.string().max(256).optional(),
}).strict();
const created = z.object({
  ok: z.literal(true), request_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  data: z.object({ transaction_id: transactionId, url: z.string(), mode: z.enum(["sandbox", "live"]) }),
});
const lookup = z.object({
  status: z.literal("success"), data: z.object({
    tid: transactionId, status: z.string().min(1).max(64), amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/u),
    currency: z.string().regex(/^[A-Z]{3}$/u),
  }),
});

function httpsUrl(value?: string): URL {
  if (!value || /[\\\s\u0000-\u001f\u007f]/u.test(value)) throw new Error("Invalid PaymentWings URL");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("Invalid PaymentWings URL");
  return url;
}

export class PaymentWingsProvider implements PaymentProvider {
  readonly id = "paymentwings";
  readonly platforms = ["web"] as const;
  readonly checkoutEnabled: boolean;
  constructor(private readonly options: PaymentWingsOptions) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) throw new Error("Invalid PaymentWings timeout");
    const { sandbox, live } = options.webhookKeys;
    if (sandbox && sandbox === live) throw new Error("PaymentWings environments require distinct webhook keys");
    if (options.enabled) {
      if (options.mode !== "sandbox") throw new Error("PaymentWings live checkout requires provider payment proof");
      if (!options.publicKey || !options.privateKey || !sandbox) throw new Error("Missing sandbox PaymentWings credentials");
      for (const url of [options.webhookUrl, options.successUrl, options.cancelUrl]) httpsUrl(url);
    }
    this.checkoutEnabled = options.enabled;
  }

  private async request(path: string, init: RequestInit): Promise<unknown> {
    try {
      const response = await (this.options.fetchImpl ?? fetch)(api + path, {
        ...init, redirect: "error", signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      if (!response.ok) {
        const rejected = [400, 401, 403, 404].includes(response.status);
        throw new ProviderError("paymentwings_request_failed", rejected ? "definite_failure" : "ambiguous");
      }
      return parseProviderJson(await response.text()).object;
    } catch (error) {
      if (error instanceof ProviderError && error.code === "paymentwings_request_failed") throw error;
      throw new ProviderError("paymentwings_response_uncertain", "ambiguous");
    }
  }

  async create(input: ProviderCreateInput): Promise<ProviderCheckout> {
    if (!this.checkoutEnabled || this.options.mode !== "sandbox" || input.environment !== "sandbox") {
      throw new ProviderError("paymentwings_checkout_disabled", "definite_failure", 400);
    }
    const amount = normalizeDecimal(input.amount);
    if (input.currency !== "USD" || !/^(?:0|[1-9]\d{0,9})(?:\.\d{1,2})?$/u.test(amount) || amount === "0"
        || !["credit_topup","subscription"].includes(input.purpose ?? "") || !/^[A-Za-z0-9_-]{1,128}$/u.test(input.order_id)) {
      throw new ProviderError("invalid_paymentwings_quote", "definite_failure", 400);
    }
    const { feePolicy } = this.options;
    if (!input.fee_policy || input.fee_policy.buyer_pays_fees !== feePolicy.buyer_pays_fees
        || input.fee_policy.merchant_pays_gw_fees !== feePolicy.merchant_pays_gw_fees) {
      throw new ProviderError("paymentwings_fee_policy_changed", "definite_failure", 409);
    }
    const fields = JSON.stringify({ currency: "USD", webhook_url: this.options.webhookUrl,
      success_url: this.options.successUrl, cancel_url: this.options.cancelUrl, metadata: input.order_id, ...feePolicy });
    const body = '{"amount":' + amount + ',' + fields.slice(1);
    const parsed = created.safeParse(await this.request("/api/v2/payment/create", {
      method: "POST", body, headers: { "content-type": "application/json", Authorization: "Bearer " + this.options.publicKey + ":" + this.options.privateKey },
    }));
    if (!parsed.success || parsed.data.data.mode !== input.environment) throw new ProviderError("paymentwings_response_uncertain", "ambiguous");
    const data = parsed.data.data;
    let checkout: URL;
    try {
      checkout = httpsUrl(data.url);
      if (checkout.origin !== "https://pay.paymentwings.com") throw new Error();
    } catch { throw new ProviderError("paymentwings_response_uncertain", "ambiguous"); }
    return { external_id: data.transaction_id, external_kind: "payment", checkout_url: checkout.href,
      expires_at: null, provider_request_id: parsed.data.request_id };
  }

  observeNotification(raw: string): { external_id: string; environment: Mode } {
    const parsed = event.safeParse(parseProviderJson(raw).object);
    if (!parsed.success) throw new ProviderError("invalid_paymentwings_notification", "definite_failure", 400);
    const { txn, timestamp, signature } = parsed.data;
    const received = Buffer.from(signature, "hex");
    for (const environment of ["sandbox", "live"] as const) {
      const key = this.options.webhookKeys[environment];
      if (!key) continue;
      const digest = createHash("md5").update([txn, String(timestamp), key].join("|")).digest();
      if (timingSafeEqual(digest, received)) return { external_id: txn, environment };
    }
    throw new ProviderError("invalid_paymentwings_signature", "definite_failure", 401);
  }

  /** Public diagnostic data cannot enter Commerce's verified getStatus/notification path. */
  async inspectTransaction(id: string) {
    if (!transactionId.safeParse(id).success) throw new ProviderError("invalid_paymentwings_transaction", "definite_failure", 400);
    const result = lookup.safeParse(await this.request("/api/lookup/" + encodeURIComponent(id), { method: "GET" }));
    if (!result.success || result.data.data.tid !== id) throw new ProviderError("paymentwings_lookup_uncertain", "ambiguous");
    return result.data.data;
  }
}
