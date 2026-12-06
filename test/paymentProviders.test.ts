import test from "node:test";
import assert from "node:assert/strict";
import { PaymentProviderRegistry, SbpProvider, StarsProvider, type PaymentProvider, type ProviderCreateInput } from "../src/payments/providers.js";

const input: ProviderCreateInput = { order_id: "order-1", attempt_id: "attempt-1", amount: "123", currency: "RUB", description: "Server product", chat_id: 8000000000000001 };

test("SBP facade retains integer RUB, persisted attempt token, internal chat context and status", async () => {
  const calls: unknown[] = [];
  const provider = new SbpProvider({
    async createPayment(value) { calls.push(value); return { external_payment_id: "external-1", checkout_url: "https://platega.example/pay", provider_expires_at: null }; },
    async getTransactionStatus(id) { assert.equal(id, "external-1"); return "CONFIRMED"; },
  });
  assert.equal((await provider.create(input)).external_id, "external-1");
  assert.deepEqual(calls[0], { token: "attempt-1", chat_id: input.chat_id, description: input.description, amount_rub: 123, metadata: { order_id: "order-1", attempt_id: "attempt-1" } });
  assert.equal((await provider.getStatus("external-1", input)).status, "paid");
  await assert.rejects(provider.getStatus("external-1"), { code: "status_context_required" });
});

test("Stars facade preserves existing invoice payload/XTR and stays unavailable to Web", async () => {
  const provider = new StarsProvider({ async createStarsInvoice(value) {
    assert.deepEqual(value, { title: "Title", description: input.description, payload: "old-invoice-payload", label: "Label", amount_xtr: 123 });
    return { invoice_link: "https://t.me/invoice" };
  } });
  const result = await provider.create({ ...input, currency: "XTR", telegram_invoice: { title: "Title", label: "Label", payload: "old-invoice-payload" } });
  assert.equal(result.external_id, "old-invoice-payload");
  const registry = new PaymentProviderRegistry([provider]);
  assert.deepEqual(registry.list("web"), []);
  assert.deepEqual(registry.list("telegram"), ["stars"]);
  assert.throws(() => registry.get("stars", "web"), { code: "payment_provider_unavailable" });
});

test("fourth test provider is registered and used without modifying product or fulfillment logic", async () => {
  const testProvider: PaymentProvider = {
    id: "test_provider", platforms: ["web"],
    async create(value) { assert.equal(value.order_id, input.order_id); return { external_id: "test-1", external_kind: "payment", checkout_url: "https://test.example/checkout", expires_at: null }; },
    async getStatus(paymentId, expected) { assert.ok(expected); return { provider: "test_provider", order_id: expected.order_id, external_payment_id: paymentId, external_invoice_id: null, status: "paid", price_amount: expected.amount, price_currency: expected.currency, pay_amount: expected.amount, paid_amount: expected.amount, pay_currency: expected.currency, raw_status: "settled" }; },
  };
  const registry = new PaymentProviderRegistry([testProvider]);
  const adapter = registry.get("test_provider", "web");
  const checkout = await adapter.create(input);
  assert.equal((await adapter.getStatus!(checkout.external_id, input)).status, "paid");
  assert.throws(() => registry.register(testProvider), /duplicate/u);
});

test('SBP account checkout has real account metadata and no fake chat',async()=>{
 let sent:unknown;const provider=new SbpProvider({async createPayment(value){sent=value;return {external_payment_id:'account-payment',checkout_url:'https://example.invalid/pay',provider_expires_at:null};},async getTransactionStatus(){return 'CONFIRMED';}});
 await provider.create({...input,chat_id:undefined,user_id:'abcd1234'});assert.deepEqual(sent,{token:'attempt-1',description:input.description,amount_rub:123,metadata:{order_id:'order-1',attempt_id:'attempt-1',accountUserId:'abcd1234'}});
 await assert.rejects(provider.create({...input,chat_id:undefined,user_id:undefined}),{code:'invalid_sbp_context'});
});

test("Platega authenticated merchant callback supplies independent RUB principal and review events", () => {
  const provider = new SbpProvider({ async createPayment() { throw new Error("unexpected create"); } },
    { merchantId: "test-merchant", secret: "test-secret" });
  const auth = JSON.stringify(["test-merchant", "test-secret"]);
  const callback = (status: string, amount: unknown = 103, currency = "RUB") =>
    JSON.stringify({ id: "test-platega-txn", status, amount, currency, paymentMethod: 2, payload: "attempt-1" });
  const accepted = provider.verifyNotification(callback("CONFIRMED"), auth);
  assert.deepEqual(accepted, { provider: "sbp", external_payment_id: "test-platega-txn", external_invoice_id: null,
    order_id: null, attempt_id: "attempt-1", status: "paid", raw_status: "CONFIRMED", price_amount: "103", price_currency: "RUB",
    pay_currency: "RUB", pay_amount: "103", paid_amount: "103" });
  for (const [source, result] of [["PENDING","pending"],["CANCELED","failed"],["CHARGEBACKED","refunded"],
    ["PARTIALLY_REFUNDED","review"],["DISPUTED","review"]]) {
    const seen = provider.verifyNotification(callback(source!), auth);
    assert.equal(seen.raw_status, source);
    assert.equal(seen.status, result);
    assert.equal(seen.paid_amount, null);
  }
  for (const credentials of [undefined, JSON.stringify(["test-merchant", "incorrect"]), JSON.stringify(["other", "test-secret"])]) {
    assert.throws(() => provider.verifyNotification(callback("CONFIRMED"), credentials), { code: "invalid_sbp_credentials" });
  }
  for (const payload of [callback("CONFIRMED", 100.07), callback("CONFIRMED", 103, "USD"), callback("NEW_STATUS")]) {
    assert.throws(() => provider.verifyNotification(payload, auth));
  }
});

test("Platega status-only lookup cannot confirm a new topup from the expected quote", async () => {
  let reads = 0;
  const provider = new SbpProvider({ async createPayment() { throw new Error("unexpected create"); },
    async getTransactionStatus() { reads++; return "CONFIRMED"; } });
  await assert.rejects(provider.getStatus("test-platega-txn", { ...input, purpose: "credit_topup" }),
    { code: "provider_payment_proof_required" });
  assert.equal(reads, 0);
});

test("only a configured HTTPS merchant endpoint identifies a Platega topup environment", () => {
  const client={async createPayment(){throw new Error("unused");}};
  const auth={merchantId:"fixture-a",secret:"fixture-key"};
  const scope=(base?:string|null,merchantId=auth.merchantId)=>new SbpProvider(client,{...auth,merchantId},base).settlementScope;
  for(const base of [undefined,null,"invalid","http://platega.fixture.invalid","https://user@platega.fixture.invalid"]) {
    assert.equal(scope(base),undefined);
  }
  const sandbox=scope("https://sandbox.fixture.invalid");
  assert.ok(sandbox);
  assert.equal(sandbox,scope("https://sandbox.fixture.invalid/"));
  assert.notEqual(sandbox,scope("https://live.fixture.invalid"));
  assert.notEqual(sandbox,scope("https://sandbox.fixture.invalid","fixture-b"));
});

test("Platega topup lookup requires verified transaction, frozen invoice token and matching RUB principal", async () => {
  const facts = { id: "external-1", amount: "123", currency: "RUB", attempt: "attempt-1", status: "CONFIRMED" };
  const provider = new SbpProvider({ async createPayment() { throw new Error("unexpected create"); }, async getTransactionDetails() { return facts; } });
  const topup = { ...input, purpose: "credit_topup" as const };
  assert.equal((await provider.getStatus("external-1", topup)).paid_amount,"123");
  for (const change of [{ id: "external-2" },{ amount: "122" },{ currency: "USD" },{ attempt: "other-attempt" }]) {
    const other = new SbpProvider({ async createPayment() { throw new Error("unexpected create"); }, async getTransactionDetails() { return { ...facts, ...change }; } });
    await assert.rejects(other.getStatus("external-1", topup), { code: "provider_payment_proof_required" });
  }
});

test("Platega refund IDs and cumulative totals survive two partial operations and repeat delivery", () => {
  const provider = new SbpProvider({ async createPayment() { throw new Error("unexpected create"); } }, { merchantId: "m", secret: "s" });
  const notify = (refundId: string, refundedAmount: number, status = "PARTIALLY_REFUNDED", refundStatus = "Succeeded") =>
    provider.verifyNotification(JSON.stringify({ id: "txn", payload: "attempt-1", currency: "RUB", amount: 103, status,
      paymentMethod: 2, refundId, refundAmount: 10.25, refundStatus, refundedAmount }),JSON.stringify(["m","s"]));
  for (const [id, total] of [["r1",10.25],["r1",10.25],["r2",20.5],["r2",20.5]] as const) {
    const payment = notify(id, total);
    assert.equal(payment.status,"review");
    assert.deepEqual(payment.refund_event,{ id, amount: "10.25", cumulative_amount: String(total), status: "Succeeded" });
  }
  assert.equal(notify("r3",20.5,"CHARGEBACKED","Declined").status,"review");
  assert.equal(notify("r4",20.5,"CHARGEBACKED").status,"review");
  assert.equal(notify("r5",103,"CHARGEBACKED").status,"refunded");
});
