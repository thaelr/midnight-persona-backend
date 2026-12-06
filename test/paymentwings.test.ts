import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PaymentWingsProvider, type PaymentWingsOptions } from "../src/payments/paymentwings.js";
import { PaymentProviderRegistry, type ProviderCreateInput } from "../src/payments/providers.js";

const txn = "3f9a1c2e-4b6d-4e8a-9f12-7c5d8e0a1b23";
const fees = { buyer_pays_fees: false, merchant_pays_gw_fees: true };
const options: PaymentWingsOptions = {
  mode: "sandbox", enabled: true, webhookKeys: { sandbox: "sandbox-synthetic", live: "live-synthetic" },
  publicKey: "public-synthetic", privateKey: "private-synthetic", timeoutMs: 1500, feePolicy: fees,
  webhookUrl: "https://gateway.example.test/web/commerce/paymentwings/webhook",
  successUrl: "https://web.example.test/return", cancelUrl: "https://web.example.test/cancel",
};
const input: ProviderCreateInput = { purpose: "credit_topup", environment: "sandbox", order_id: "credit-order-24",
  attempt_id: "attempt-24", amount: "4.99", currency: "USD", description: "Credits", fee_policy: fees };
const result = { ok: true, request_id: "req_fixture", data: { transaction_id: txn, url: "https://pay.paymentwings.com/" + txn, mode: "sandbox" } };
const response = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
function webhook(key: string, status = "COMPLETED", metadata = input.order_id) {
  const timestamp = 1759532400;
  return JSON.stringify({ status, txn, timestamp, signature: createHash("md5").update(txn + "|" + timestamp + "|" + key).digest("hex"), metadata });
}

test("sandbox hosted checkout sends exact USD principal and frozen fee flags; saves request ID", async () => {
  let calls = 0;
  const provider = new PaymentWingsProvider({ ...options, fetchImpl: async (target, request) => {
    calls++;
    assert.equal(String(target), "https://api.paymentwings.com/api/v2/payment/create");
    assert.equal(request?.redirect, "error");
    assert.equal(request?.method, "POST");
    assert.equal(new Headers(request?.headers).get("authorization"), "Bearer public-synthetic:private-synthetic");
    assert.match(String(request?.body), /"amount":4\.99,/u);
    assert.deepEqual(JSON.parse(String(request?.body)), { amount: 4.99, currency: "USD", metadata: input.order_id,
      webhook_url: options.webhookUrl, success_url: options.successUrl, cancel_url: options.cancelUrl, ...fees });
    return response(result);
  } });
  assert.deepEqual(await provider.create(input), { external_id: txn, external_kind: "payment", expires_at: null,
    checkout_url: result.data.url, provider_request_id: "req_fixture" });
  assert.equal(calls, 1);
});

test("invalid currency, fraction, environment, fee confirmation and action SKU never create a checkout", async () => {
  let calls = 0;
  const provider = new PaymentWingsProvider({ ...options, fetchImpl: async () => { calls++; return response(result); } });
  for (const change of [{ currency: "RUB" }, { amount: "0" }, { amount: "0.001" }, { amount: "-1" },
    { environment: "live" as const }, { fee_policy: undefined }, { fee_policy: { ...fees, buyer_pays_fees: true } }, { purpose: undefined }]) {
    await assert.rejects(provider.create({ ...input, ...change }));
  }
  assert.equal(calls, 0);
});

test("ambiguous create never retries and does not bind a different mode or checkout host", async () => {
  const outcomes = [
    () => response({ ...result, data: { ...result.data, mode: "live" } }),
    () => response({ ...result, data: { ...result.data, url: "https://checkout.example.test/" + txn } }),
    () => response({ ...result, data: { ...result.data, transaction_id: null } }),
    () => response({ ok: true, data: null }),
    () => new Response("busy", { status: 429 }), () => new Response("unavailable", { status: 503 }),
    () => { throw new DOMException("fixture timeout", "TimeoutError"); },
  ];
  for (const fetchResult of outcomes) {
    let calls = 0;
    const provider = new PaymentWingsProvider({ ...options, fetchImpl: async () => { calls++; return fetchResult(); } });
    await assert.rejects(provider.create(input), { outcome: "ambiguous" });
    assert.equal(calls, 1);
  }
});

test("signed notification identifies its transaction/environment only, even on replay or changed unsigned fields", () => {
  const provider = new PaymentWingsProvider(options);
  const same = { external_id: txn, environment: "sandbox" };
  for (const raw of [webhook("sandbox-synthetic"), webhook("sandbox-synthetic"), webhook("sandbox-synthetic","PENDING","other-order")]) {
    assert.deepEqual(provider.observeNotification(raw), same);
  }
  assert.deepEqual(provider.observeNotification(webhook("live-synthetic")), { external_id: txn, environment: "live" });
  assert.throws(() => provider.observeNotification(webhook("unknown-fixture")), { code: "invalid_paymentwings_signature" });
  assert.throws(() => provider.observeNotification("{}"), { code: "invalid_paymentwings_notification" });
  assert.equal("getStatus" in provider, false);
  assert.equal("verifyNotification" in provider, false);
});

test("public lookup is diagnostic, sends no credentials, and validates the returned transaction", async () => {
  let echo = txn;
  const provider = new PaymentWingsProvider({ ...options, fetchImpl: async (target, request) => {
    assert.equal(String(target), "https://api.paymentwings.com/api/lookup/" + txn);
    assert.equal(new Headers(request?.headers).has("authorization"), false);
    assert.equal(request?.redirect, "error");
    return response({ status: "success", data: { status: "COMPLETED", tid: echo, amount: "4.99", currency: "USD" } });
  } });
  const snapshot = await provider.inspectTransaction(txn);
  assert.deepEqual(snapshot, { status: "COMPLETED", tid: txn, amount: "4.99", currency: "USD" });
  echo = "3f9a1c2e-4b6d-4e8a-9f12-7c5d8e0a1b24";
  await assert.rejects(provider.inspectTransaction(txn), { code: "paymentwings_lookup_uncertain" });
});

test("disabled creation retains receipt observation for both saved environments and never lists a Telegram provider", async () => {
  const provider = new PaymentWingsProvider({ ...options, enabled: false });
  const registry = new PaymentProviderRegistry([provider]);
  assert.deepEqual(registry.list("web"), []);
  assert.deepEqual(registry.list("telegram"), []);
  assert.deepEqual(registry.get("paymentwings","web").observeNotification!(webhook("sandbox-synthetic")), { external_id: txn, environment: "sandbox" });
  await assert.rejects(provider.create(input), { code: "paymentwings_checkout_disabled" });
  assert.throws(() => new PaymentWingsProvider({ ...options, mode: "live" }), /provider payment proof/u);
  assert.throws(() => new PaymentWingsProvider({ ...options, webhookKeys: { sandbox: "same", live: "same" } }), /distinct/u);
});
