import {setMediaPlanFixture} from './support/commerceConfig.js';
import test from "node:test";
import assert from "node:assert/strict";
import { installTestEnv } from "./testEnv.js";

installTestEnv();
process.env.MEDIA_STORAGE_BASE_URL = "https://media.example.com";
setMediaPlanFixture('subscriptions',[
  {
    sku: "payment_plan_2",
    days: 14,
    amount_xtr: 100,
    title: "text",
    description: "text",
    label: "text",
    button_text: "text",
  },
],true);
setMediaPlanFixture('photos',[
  {
    sku: "payment_media_1",
    amount_xtr: 10,
    title: "text",
    description: "text",
    label: "text",
    button_text: "text",
  },
],true);
setMediaPlanFixture('actions',[
  {
    sku: "payment_action_1",
    feature_key: "fast_scene_skip",
    amount_xtr: 50,
    title: "text",
    description: "text",
    label: "text",
    button_text: "text",
  },
  {
    sku: "payment_action_2",
    feature_key: "scene_unlock",
    amount_xtr: 80,
    title: "text",
    description: "text",
    label: "text",
    button_text: "text",
  },
],true);

const { MediaCommerceRepository } = await import(
  "../src/application/mediaCommerceRepository.js"
);
const { ChatAccessRepository } = await import(
  "../src/application/chatAccessRepository.js"
);
const { MediaRepositoryContractError } = await import(
  "../src/mediaCommerceRepository/errors.js"
);

type TaggedCall = {
  sql: string;
  values: unknown[];
};

type JsonParameter = {
  value: unknown;
  type: number;
};

function createTaggedQueryStub(responses: unknown[][] = []) {
  const calls: TaggedCall[] = [];
  const query = (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const sql = strings.reduce(
      (acc, part, index) => acc + part + (index < values.length ? `$${index + 1}` : ""),
      "",
    );
    calls.push({ sql, values });
    return Promise.resolve((responses.shift() ?? []) as []);
  };

  return {
    calls,
    query: Object.assign(query, { begin: <T>(fn: (tx: typeof query) => T) => fn(query) }),
  };
}

function assertJsonbParameter(value: unknown, expectedValue: unknown) {
  assert.equal(typeof value, "object");
  assert.ok(value != null);
  assert.equal((value as JsonParameter).type, 3802);
  assert.notEqual(typeof (value as JsonParameter).value, "string");
  assert.deepEqual((value as JsonParameter).value, expectedValue);
}

test("loadAccountLanguage resolves the saved account and defaults legacy users to Russian", async () => {
  const first = createTaggedQueryStub([[{ language: "en" }]]);
  const englishRepository = new MediaCommerceRepository(first.query as never);
  assert.equal(await englishRepository.loadAccountLanguage(101, 202), "en");
  assert.match(first.calls[0]?.sql ?? "", /public\.user_identities/);
  assert.match(first.calls[0]?.sql ?? "", /public\.chat_state/);
  assert.deepEqual(first.calls[0]?.values, [202, 101]);

  const legacy = createTaggedQueryStub([[{ language: null }]]);
  const legacyRepository = new MediaCommerceRepository(legacy.query as never);
  assert.equal(await legacyRepository.loadAccountLanguage(101, null), "ru");
});

test("loadOfferStats delegates to media_load_offer_stats and preserves empty-catalog result", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      chat_id: 101,
      scene_session_id: "scene-yufi",
      turn_no: 5,
      scene_turn_no: 2,
      media_signature: "villa_hall_close",
      base_price_xtr: 10,
      should_offer: true,
      subscription_active: false,
      subscription_sku: null,
      subscription_until: null,
      delivered_in_scene: 0,
      total_available: 0,
      unseen_available: 0,
      existing_panel_message_id: null,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadOfferStats({
    chat_id: 101,
    scene_session_id: "scene-yufi",
    turn_no: 5,
    media_signature: "villa_hall_close",
    scene_turn_no: 2,
    base_price_xtr: 10,
    should_offer: true,
  });

  assert.ok(result);
  assert.equal(result.total_available, 0);
  assert.equal(result.unseen_available, 0);
  assert.equal(result.subscription_active, false);
  assert.equal(calls.length, 1);
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_load_offer_stats\(/u);
});

test("loadMediaContext delegates to media_load_media_context and preserves empty-catalog result", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      chat_id: 101,
      scene_session_id: "scene-yufi",
      turn_no: 5,
      scene_turn_no: 2,
      media_signature: "villa_hall_close",
      current_uuid: null,
      target_message_id: 777,
      base_price_xtr: 10,
      action_kind: "photo_request",
      requested_action: "photo_request",
      invoice_token: null,
      force_deliver_after_payment: false,
      paid_access_mode: null,
      callback_valid: true,
      panel_text: "panel",
      panel_entities_json: [],
      subscription_active: false,
      subscription_sku: null,
      subscription_until: null,
      delivered_in_scene: 0,
      total_available: 0,
      unseen_available: 0,
      unlocked_items_json: [],
      next_unseen_json: null,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadMediaContext({
    chat_id: 101,
    scene_session_id: "scene-yufi",
    turn_no: 5,
    scene_turn_no: 2,
    media_signature: "villa_hall_close",
    current_uuid: null,
    target_message_id: 777,
    base_price_xtr: 10,
    action_kind: "photo_request",
    requested_action: "photo_request",
    invoice_token: null,
    force_deliver_after_payment: false,
    paid_access_mode: null,
    callback_valid: true,
    panel_text: "panel",
    panel_entities_json: [],
  });

  assert.ok(result);
  assert.equal(result.total_available, 0);
  assert.equal(result.unseen_available, 0);
  assert.deepEqual(result.unlocked_items_json, []);
  assert.equal(result.next_unseen_json, null);
  assert.equal(calls.length, 1);
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_load_media_context\(/u);
});

test("loadOfferStats delegates to media_load_offer_stats with populated catalog result", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      chat_id: 101,
      scene_session_id: "scene-vivian",
      turn_no: 5,
      scene_turn_no: 2,
      media_signature: "hotel_room_close",
      base_price_xtr: 10,
      should_offer: true,
      subscription_active: false,
      subscription_sku: null,
      subscription_until: null,
      delivered_in_scene: 0,
      total_available: 3,
      unseen_available: 3,
      existing_panel_message_id: null,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadOfferStats({
    chat_id: 101,
    scene_session_id: "scene-vivian",
    turn_no: 5,
    media_signature: "hotel_room_close",
    scene_turn_no: 2,
    base_price_xtr: 10,
    should_offer: true,
  });

  assert.ok(result);
  assert.equal(result.total_available, 3);
  assert.equal(calls.length, 1);
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_load_offer_stats\(/u);
});

test("loadMediaContext delegates to media_load_media_context and hydrates media URLs", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      chat_id: 101,
      scene_session_id: "scene-vivian",
      turn_no: 5,
      scene_turn_no: 2,
      media_signature: "hotel_room_close",
      current_uuid: null,
      target_message_id: 777,
      base_price_xtr: 10,
      action_kind: "photo_request",
      requested_action: "photo_request",
      invoice_token: null,
      force_deliver_after_payment: false,
      paid_access_mode: null,
      callback_valid: true,
      panel_text: "panel",
      panel_entities_json: [],
      subscription_active: false,
      subscription_sku: null,
      subscription_until: null,
      delivered_in_scene: 0,
      total_available: 3,
      unseen_available: 2,
      unlocked_items_json: [],
      next_unseen_json: {
        uuid: "u-2",
        bucket_name: "media_bucket",
        storage_path: "char-1/u-2.jpg",
        sort_order: 2,
      },
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadMediaContext({
    chat_id: 101,
    scene_session_id: "scene-vivian",
    turn_no: 5,
    scene_turn_no: 2,
    media_signature: "hotel_room_close",
    current_uuid: null,
    target_message_id: 777,
    base_price_xtr: 10,
    action_kind: "photo_request",
    requested_action: "photo_request",
    invoice_token: null,
    force_deliver_after_payment: false,
    paid_access_mode: null,
    callback_valid: true,
    panel_text: "panel",
    panel_entities_json: [],
  });

  assert.ok(result);
  assert.equal(result.total_available, 3);
  const nextUnseen = result.next_unseen_json as { photo_url?: string } | null;
  assert.equal(
    nextUnseen?.photo_url,
    "https://media.example.com/storage/v1/object/public/media_bucket/char-1/u-2.jpg",
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_load_media_context\(/u);
});

test("loadPhotoByUuid hydrates the exact catalog photo used by a consumed callback retry", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      uuid: "u-2",
      bucket_name: "media_bucket",
      storage_path: "char-1/u-2.jpg",
      sort_order: 2,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadPhotoByUuid("u-2");

  assert.equal(result?.uuid, "u-2");
  assert.equal(
    result?.photo_url,
    "https://media.example.com/storage/v1/object/public/media_bucket/char-1/u-2.jpg",
  );
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_catalog/u);
  assert.deepEqual(calls[0]?.values, ["u-2"]);
});

test("loadCallbackToken delegates to media_load_interaction_token with fixed shape", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      requested_token: "cb-1",
      token: "cb-1",
      kind: "button_callback",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: { current_uuid: "u-1" },
      status: "active",
      action_kind: "photo_request",
      expires_at: "2026-08-14T10:00:00.000Z",
      sku: null,
      amount_xtr: null,
      telegram_invoice_message_id: null,
      found: true,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadCallbackToken("cb-1", 101);

  assert.equal(result?.token, "cb-1");
  assert.equal(result?.expires_at, "2026-08-14T10:00:00.000Z");
  assert.equal(result?.found, true);
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_load_interaction_token\(/u);
});

test("loadCallbackToken accepts persisted JSON object strings", async () => {
  const { query } = createTaggedQueryStub([[
    {
      requested_token: "cb-1",
      token: "cb-1",
      kind: "button_callback",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: "{\"current_uuid\":\"u-1\"}",
      status: "active",
      action_kind: "photo_request",
      expires_at: "2026-08-14T10:00:00.000Z",
      found: true,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadCallbackToken("cb-1", 101);

  assert.deepEqual(result?.payload_json, { current_uuid: "u-1" });
});

test("found persisted token rows reject corrupt payload_json", async () => {
  const invalidPayloads = [
    "not-json",
    "[1,2,3]",
    "\"scalar\"",
    null,
  ];

  for (const payload_json of invalidPayloads) {
    const { query } = createTaggedQueryStub([[
      {
        requested_token: "cb-1",
        token: "cb-1",
        kind: "button_callback",
        chat_id: 101,
        scene_session_id: "scene-1",
        turn_no: 5,
        payload_json,
        status: "active",
        action_kind: "photo_request",
        expires_at: "2026-08-14T10:00:00.000Z",
        found: true,
      },
    ]]);
    const repository = new MediaCommerceRepository(query as never);

    await assert.rejects(
      () => repository.loadCallbackToken("cb-1", 101),
      MediaRepositoryContractError,
    );
  }
});

test("loadInvoiceToken delegates to payload-aware media_load_invoice_token and preserves invoice fields", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      requested_token: "inv-1",
      token: "inv-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: { invoice_link: "https://example.com/invoice" },
      status: "invoice_sent",
      action_kind: "photo_payment",
      expires_at: "2026-08-14T10:00:00.000Z",
      sku: "payment_media_1",
      amount_xtr: 10,
      telegram_invoice_message_id: 777,
      found: true,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadInvoiceToken("inv-1", 101);

  assert.equal(result?.token, "inv-1");
  assert.equal(result?.sku, "payment_media_1");
  assert.equal(result?.amount_xtr, 10);
  assert.equal(result?.telegram_invoice_message_id, 777);
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_load_invoice_token\(/u);
});

test("not-found invoice token keeps null payload as ordinary not-found", async () => {
  const { query } = createTaggedQueryStub([[
    {
      requested_token: "missing",
      token: null,
      kind: null,
      chat_id: null,
      scene_session_id: null,
      turn_no: null,
      payload_json: null,
      status: null,
      action_kind: null,
      sku: null,
      amount_xtr: null,
      telegram_invoice_message_id: null,
      found: false,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadInvoiceToken("missing", 101);

  assert.equal(result?.found, false);
  assert.equal(result?.payload_json, null);
});

test("loadInvoiceTokenByExternalPaymentId delegates to dedicated lookup and preserves invoice fields", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      requested_token: "platega-transaction-1",
      token: "inv-sbp-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: { action_kind: "subscription_payment" },
      status: "invoice_sent",
      action_kind: "subscription_payment",
      sku: "payment_plan_2",
      payment_source: "sbp",
      amount: 299,
      currency: "RUB",
      checkout_url: "https://pay.platega.example/redirect/1",
      external_payment_id: "platega-transaction-1",
      amount_xtr: null,
      expires_at: "2026-08-14T10:00:00.000Z",
      telegram_invoice_message_id: 777,
      found: true,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadInvoiceTokenByExternalPaymentId(
    "platega-transaction-1",
  );

  assert.equal(result?.token, "inv-sbp-1");
  assert.equal(result?.payment_source, "sbp");
  assert.equal(result?.amount, 299);
  assert.equal(result?.currency, "RUB");
  assert.equal(result?.external_payment_id, "platega-transaction-1");
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_load_invoice_token_by_external_payment_id\(/u);
});

test("upsertCallbackTokens delegates to media_upsert_callback_tokens", async () => {
  const { query, calls } = createTaggedQueryStub([[{ inserted_count: 2 }]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.upsertCallbackTokens([
    {
      token: "cb-1",
      kind: "button_callback",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: { current_uuid: "u-1" },
      status: "active",
      action_kind: "photo_request",
      expires_at: "2026-08-14T10:00:00.000Z",
    },
    {
      token: "cb-2",
      kind: "button_callback",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: { current_uuid: "u-2" },
      status: "active",
      action_kind: "photo_request",
      expires_at: "2026-08-14T10:05:00.000Z",
    },
  ]);

  assert.equal(result, 2);
  assert.match(calls[0]?.sql ?? "", /public\.media_upsert_callback_tokens/u);
  assertJsonbParameter(calls[0]?.values[0], [
    {
      token: "cb-1",
      kind: "button_callback",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: { current_uuid: "u-1" },
      status: "active",
      action_kind: "photo_request",
      expires_at: "2026-08-14T10:00:00.000Z",
    },
    {
      token: "cb-2",
      kind: "button_callback",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: { current_uuid: "u-2" },
      status: "active",
      action_kind: "photo_request",
      expires_at: "2026-08-14T10:05:00.000Z",
    },
  ]);
});

test("storeInvoiceLinks delegates to media_store_invoice_links", async () => {
  const { query, calls } = createTaggedQueryStub([[{ updated_count: 2 }]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.storeInvoiceLinks([
    { token: "inv-1", chat_id: 101, invoice_link: "https://example.com/1" },
    { token: "inv-2", chat_id: 101, invoice_link: "https://example.com/2" },
  ]);

  assert.equal(result, 2);
  assert.match(calls[0]?.sql ?? "", /public\.media_store_invoice_links/u);
  assertJsonbParameter(calls[0]?.values[0], [
    { token: "inv-1", chat_id: 101, invoice_link: "https://example.com/1" },
    { token: "inv-2", chat_id: 101, invoice_link: "https://example.com/2" },
  ]);
});

test("claimSbpCheckoutCreation delegates to media_claim_sbp_checkout_creation", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      token: "inv-sbp-1",
      chat_id: 101,
      checkout_url: null,
      external_payment_id: null,
      claim_acquired: true,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.claimSbpCheckoutCreation("inv-sbp-1", 101);

  assert.equal(result?.token, "inv-sbp-1");
  assert.equal(result?.chat_id, 101);
  assert.equal(result?.claim_acquired, true);
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_claim_sbp_checkout_creation\(/u);
});

test("releaseSbpCheckoutCreation delegates to media_release_sbp_checkout_creation", async () => {
  const { query, calls } = createTaggedQueryStub([[{ updated_count: 1 }]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.releaseSbpCheckoutCreation("inv-sbp-1", 101);

  assert.equal(result, 1);
  assert.match(calls[0]?.sql ?? "", /public\.media_release_sbp_checkout_creation/u);
});

test("loadFreeCredits reads account balances through chat_state ownership", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      chat_id: 101,
      active_scene_session_id: "scene-1",
      free_fast_scene_skips: 2,
      free_scene_unlocks: 1,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadFreeCredits(101);

  assert.equal(result?.chat_id, 101);
  assert.equal(result?.active_scene_session_id, "scene-1");
  assert.equal(result?.free_fast_scene_skips, 2);
  assert.equal(result?.free_scene_unlocks, 1);
  assert.match(calls[0]?.sql ?? "", /FROM public\.chat_state cs/u);
  assert.match(calls[0]?.sql ?? "", /JOIN public\.users account/u);
  assert.match(calls[0]?.sql ?? "", /account\.entitlements_jsonb/u);
});

test("redeemFreeFastSceneSkip delegates to media_redeem_free_fast_scene_skip", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      token: "free-skip-token",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: { action_kind: "free_fast_scene_skip" },
      action_kind: "free_fast_scene_skip",
      status: "active",
      redeemed: true,
      already_consumed: false,
      already_fulfilled: false,
      remaining_credits: 0,
      reason: "redeemed",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.redeemFreeFastSceneSkip("free-skip-token", 101);

  assert.equal(result?.redeemed, true);
  assert.equal(result?.action_kind, "free_fast_scene_skip");
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_redeem_free_fast_scene_skip\(/u);
});

test("redeemFreeSceneUnlock delegates to media_redeem_free_scene_unlock", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      token: "free-unlock-token",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: { action_kind: "free_scene_unlock" },
      action_kind: "free_scene_unlock",
      status: "fulfilled",
      redeemed: true,
      already_consumed: false,
      already_fulfilled: false,
      remaining_credits: 0,
      reason: "redeemed",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.redeemFreeSceneUnlock("free-unlock-token", 101);

  assert.equal(result?.redeemed, true);
  assert.equal(result?.action_kind, "free_scene_unlock");
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_redeem_free_scene_unlock\(/u);
});

test("redeemFreePhotoUnlock delegates to media_redeem_free_photo_unlock", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      token: "photo-token",
      chat_id: 101,
      payload_json: { action_kind: "free_photo_unlock" },
      action_kind: "free_photo_unlock",
      redeemed: true,
      reason: "redeemed",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);
  const result = await repository.redeemFreePhotoUnlock("photo-token", 101);

  assert.equal(result?.redeemed, true);
  assert.match(calls[0]?.sql ?? "", /public\.media_redeem_free_photo_unlock\(/u);
  assert.deepEqual(calls[0]?.values, ["photo-token", 101, 3]);
});

test("not-found free-action redeem keeps null payload as ordinary not-found", async () => {
  const { query } = createTaggedQueryStub([[
    {
      token: null,
      chat_id: null,
      scene_session_id: null,
      turn_no: null,
      payload_json: null,
      action_kind: null,
      status: null,
      redeemed: false,
      already_consumed: false,
      already_fulfilled: false,
      remaining_credits: null,
      reason: "not_found",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.redeemFreePhotoUnlock("missing", 101);

  assert.equal(result?.reason, "not_found");
  assert.equal(result?.payload_json, null);
});

test("existing free-action redeem rejects null payload", async () => {
  const { query } = createTaggedQueryStub([[
    {
      token: "photo-token",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: null,
      action_kind: "free_photo_unlock",
      status: "active",
      redeemed: true,
      already_consumed: false,
      already_fulfilled: false,
      remaining_credits: 0,
      reason: "redeemed",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  await assert.rejects(
    () => repository.redeemFreePhotoUnlock("photo-token", 101),
    MediaRepositoryContractError,
  );
});

test("finalizeFreePhotoUnlock delegates the exact photo UUID to its dedicated RPC", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      chat_id: 101,
      n: 5,
      scene_session_id: "scene-1",
      scene_turn_no: 3,
      media_signature: "hotel_room_close",
      price_required: 0,
      panel_message_id: 777,
      stored_count: 1,
      invoice_rows_updated: 1,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.finalizeFreePhotoUnlock({
    token: "photo-token",
    chat_id: 101,
    scene_session_id: "scene-1",
    turn_no: 5,
    scene_turn_no: 3,
    media_signature: "hotel_room_close",
    uuid: "u-2",
    panel_message_id: 777,
  });

  assert.equal(result?.stored_count, 1);
  assert.match(calls[0]?.sql ?? "", /public\.media_finalize_free_photo_unlock\(/u);
  assert.deepEqual(calls[0]?.values, [
    "photo-token",
    101,
    "scene-1",
    5,
    3,
    "hotel_room_close",
    "u-2",
    777,
  ]);
});

test("loadStoredInvoiceTokens delegates to media_load_stored_invoice_tokens", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      token: "inv-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      scene_turn_no: null,
      payload_json: { invoice_link: "https://example.com/invoice" },
      sku: "payment_media_1",
      amount_xtr: 10,
      telegram_invoice_payload: "inv-payload",
      expires_at: "2026-08-14T10:00:00.000Z",
      telegram_invoice_message_id: 777,
      invoice_link: "https://example.com/invoice",
      stored: false,
      invoice_title: "",
      invoice_description: "",
      invoice_label: "",
      invoice_button_text: "",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadStoredInvoiceTokens(["inv-1"]);

  assert.equal(result.length, 1);
  assert.equal(result[0]?.invoice_link, "https://example.com/invoice");
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_load_stored_invoice_tokens\(/u);
  assertJsonbParameter(calls[0]?.values[0], ["inv-1"]);
});

test("loadStoredInvoiceTokens rejects corrupt persisted payload_json", async () => {
  const { query } = createTaggedQueryStub([[
    {
      token: "inv-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      scene_turn_no: null,
      payload_json: [],
      sku: "payment_media_1",
      amount_xtr: 10,
      telegram_invoice_payload: "inv-payload",
      expires_at: "2026-08-14T10:00:00.000Z",
      telegram_invoice_message_id: 777,
      invoice_link: "https://example.com/invoice",
      stored: false,
      invoice_title: "",
      invoice_description: "",
      invoice_label: "",
      invoice_button_text: "",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  await assert.rejects(
    () => repository.loadStoredInvoiceTokens(["inv-1"]),
    MediaRepositoryContractError,
  );
});

test("storeSubscriptionOfferMessageId delegates to media_store_subscription_offer_message_id", async () => {
  const { query, calls } = createTaggedQueryStub([[{ updated_count: 2 }]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.storeSubscriptionOfferMessageId(
    ["inv-1", "inv-2"],
    101,
    777,
  );

  assert.equal(result, 2);
  assert.match(calls[0]?.sql ?? "", /public\.media_store_subscription_offer_message_id/u);
  assertJsonbParameter(calls[0]?.values[0], ["inv-1", "inv-2"]);
});

test("active subscription offer pointer delegates compare-and-pop and clear RPCs", async () => {
  const { query, calls } = createTaggedQueryStub([
    [{ message_id: 777 }],
    [{ cleared_count: 1 }],
  ]);
  const chatRepository = new ChatAccessRepository(query as never);
  const commerceRepository = new MediaCommerceRepository(query as never);

  const popped = await chatRepository.popActiveSubscriptionOffer(101, "telegram:2");
  const cleared = await commerceRepository.clearActiveSubscriptionOffer(101, "telegram:1");

  assert.equal(popped, 777);
  assert.equal(cleared, 1);
  assert.match(calls[0]?.sql ?? "", /public\.media_pop_active_subscription_offer/u);
  assert.deepEqual(calls[0]?.values, [101, "telegram:2"]);
  assert.match(calls[1]?.sql ?? "", /public\.media_clear_active_subscription_offer/u);
  assert.deepEqual(calls[1]?.values, [101, "telegram:1"]);
});

test("loadAbTestAssignment reads one account-level assignment", async () => {
  const assignment = {
    variant: "B",
    assigned_at: "2026-09-10T10:00:00.000Z",
  };
  const { query, calls } = createTaggedQueryStub([[{ assignment }]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadAbTestAssignment(
    101,
    "subscription_offer|2020-01-01T00:00:00+00:00",
  );

  assert.deepEqual(result, assignment);
  assert.match(calls[0]?.sql ?? "", /account\.ab_tests_json ->/u);
  assert.match(calls[0]?.sql ?? "", /JOIN public\.users account/u);
  assert.match(calls[0]?.sql ?? "", /WHERE cs\.chat_id =/u);
});

test("storeAbTestAssignment stores assignment only when the run key is absent", async () => {
  const assignment = {
    variant: "B",
    assigned_at: "2026-09-10T10:00:00.000Z",
  };
  const { query, calls } = createTaggedQueryStub([[{ assignment }]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.storeAbTestAssignment(
    101,
    "subscription_offer|2020-01-01T00:00:00+00:00",
    assignment,
  );

  assert.deepEqual(result, assignment);
  assert.match(calls[0]?.sql ?? "", /jsonb_set/u);
  assert.match(calls[0]?.sql ?? "", /NOT \(/u);
  assert.match(calls[0]?.sql ?? "", /\? \$\d+::text/u);
  assert.match(calls[0]?.sql ?? "", /UPDATE public\.users account/u);
  assertJsonbParameter(calls[0]?.values[2], assignment);
});

test("recordAbTestDelivered writes minimal internal event into chat_messages", async () => {
  const { query, calls } = createTaggedQueryStub([[{ inserted_count: 1 }]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.recordAbTestDelivered({
    chat_id: 101,
    scene_session_id: "scene-1",
    turn_no: 5,
    scene_turn_no: 3,
    ab_test: {
      key: "subscription_offer",
      starts_at: "2020-01-01T00:00:00+00:00",
      version: "v2",
      variant: "B",
    },
  });

  assert.equal(result, 1);
  assert.match(calls[0]?.sql ?? "", /INSERT INTO public\.chat_messages/u);
  assert.match(calls[0]?.sql ?? "", /'ab_delivered'/u);
  assert.match(calls[0]?.sql ?? "", /'internal'/u);
  assert.match(calls[0]?.sql ?? "", /ON CONFLICT \(source, chat_id, source_event_id\)/u);
  assertJsonbParameter(calls[0]?.values[5], {
    key: "subscription_offer",
    starts_at: "2020-01-01T00:00:00+00:00",
    version: "v2",
    variant: "B",
  });
});

test("storePrecheckoutResult marks rejected invoice_sent token as failed in atomic SQL", async () => {
  const { query, calls } = createTaggedQueryStub();
  const repository = new MediaCommerceRepository(query as never);

  await repository.storePrecheckoutResult({
    token: "inv_payload",
    pre_checkout_query_id: "pcq-1",
    ok: false,
    error_message: "invoice_status_invalid",
  });

  assert.equal(calls.length, 1);
  assert.match(calls[0]?.sql ?? "", /SELECT public\.media_store_precheckout_result\(/u);
});

test("storePrecheckoutResult does not overwrite paid token status or failure_reason in late rejection SQL", async () => {
  const { query, calls } = createTaggedQueryStub();
  const repository = new MediaCommerceRepository(query as never);

  await repository.storePrecheckoutResult({
    token: "inv_payload",
    pre_checkout_query_id: "pcq-2",
    ok: false,
    error_message: "invoice_status_invalid",
  });

  assert.equal(calls.length, 1);
  assert.match(calls[0]?.sql ?? "", /public\.media_store_precheckout_result/u);
});

test("storePrecheckoutResult does not overwrite fulfilled token status or failure_reason in late rejection SQL", async () => {
  const { query, calls } = createTaggedQueryStub();
  const repository = new MediaCommerceRepository(query as never);

  await repository.storePrecheckoutResult({
    token: "inv_payload",
    pre_checkout_query_id: "pcq-3",
    ok: false,
    error_message: "invoice_status_invalid",
  });

  assert.equal(calls.length, 1);
  assert.match(calls[0]?.sql ?? "", /public\.media_store_precheckout_result/u);
});

test("upsertInvoiceToken delegates to media_upsert_invoice_token and preserves first-insert shape", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      token: "inv-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      scene_turn_no: 2,
      payload_json: {},
      sku: "payment_media_1",
      amount_xtr: 10,
      telegram_invoice_payload: "inv-payload",
      expires_at: "2026-08-14T10:00:00.000Z",
      telegram_invoice_message_id: null,
      invoice_link: null,
      stored: true,
      invoice_title: "Photo",
      invoice_description: "Unlock photo",
      invoice_label: "Photo",
      invoice_button_text: "Get photo",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.upsertInvoiceToken({
    token: "inv-1",
    kind: "invoice_payload",
    chat_id: 101,
    scene_session_id: "scene-1",
    turn_no: 5,
    scene_turn_no: 2,
    payload_json: {},
    action_kind: "photo_payment",
    sku: "payment_media_1",
    payment_source: "stars",
    amount: 10,
    currency: "XTR",
    amount_xtr: 10,
    telegram_invoice_payload: "inv-payload",
    checkout_url: null,
    expires_at: "2026-08-14T10:00:00.000Z",
    invoice_title: "Photo",
    invoice_description: "Unlock photo",
    invoice_label: "Photo",
    invoice_button_text: "Get photo",
  });

  assert.equal(result?.stored, true);
  assert.equal(result?.token, "inv-1");
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_upsert_invoice_token\(/u);
  assertJsonbParameter(calls[0]?.values[6], {});
});

test("upsertInvoiceToken preserves idempotent repeat shape through media_upsert_invoice_token", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      token: "inv-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      scene_turn_no: 2,
      payload_json: { invoice_link: "https://example.com/invoice" },
      sku: "payment_media_1",
      amount_xtr: 10,
      telegram_invoice_payload: "inv-payload",
      expires_at: "2026-08-14T10:00:00.000Z",
      telegram_invoice_message_id: 777,
      invoice_link: "https://example.com/invoice",
      stored: false,
      invoice_title: "Photo",
      invoice_description: "Unlock photo",
      invoice_label: "Photo",
      invoice_button_text: "Get photo",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.upsertInvoiceToken({
    token: "inv-1",
    kind: "invoice_payload",
    chat_id: 101,
    scene_session_id: "scene-1",
    turn_no: 5,
    scene_turn_no: 2,
    payload_json: {},
    action_kind: "photo_payment",
    sku: "payment_media_1",
    payment_source: "stars",
    amount: 10,
    currency: "XTR",
    amount_xtr: 10,
    telegram_invoice_payload: "inv-payload",
    checkout_url: null,
    expires_at: "2026-08-14T10:00:00.000Z",
    invoice_title: "Photo",
    invoice_description: "Unlock photo",
    invoice_label: "Photo",
    invoice_button_text: "Get photo",
  });

  assert.equal(result?.stored, false);
  assert.equal(result?.invoice_link, "https://example.com/invoice");
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_upsert_invoice_token\(/u);
  assertJsonbParameter(calls[0]?.values[6], {});
});

test("upsertInvoiceToken normalizes string payload_json into an object before calling media_upsert_invoice_token", async () => {
  const { query, calls } = createTaggedQueryStub([[{chat_id:"101", user_id:"owner"}], [{user_id:"owner"}], [{user_id:"owner", full_active:false}], [
    {
      token: "inv-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: null,
      turn_no: null,
      scene_turn_no: null,
      payload_json: { subscription_days: 14 },
      sku: "payment_plan_2",
      amount_xtr: 100,
      telegram_invoice_payload: "inv-1",
      checkout_url: null,
      expires_at: "2026-08-14T10:00:00.000Z",
      telegram_invoice_message_id: null,
      invoice_link: null,
      stored: true,
      invoice_title: "Plan",
      invoice_description: "Desc",
      invoice_label: "Label",
      invoice_button_text: "Button",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  await repository.upsertInvoiceToken({
    token: "inv-1",
    kind: "invoice_payload",
    chat_id: 101,
    scene_session_id: null,
    turn_no: null,
    scene_turn_no: null,
    payload_json: "{\"subscription_days\":14}" as never,
    action_kind: "subscription_payment",
    sku: "payment_plan_2",
    payment_source: "stars",
    amount: 100,
    currency: "XTR",
    amount_xtr: 100,
    telegram_invoice_payload: "inv-1",
    checkout_url: null,
    expires_at: "2026-08-14T10:00:00.000Z",
    invoice_title: "Plan",
    invoice_description: "Desc",
    invoice_label: "Label",
    invoice_button_text: "Button",
  });

  assert.equal(calls.length, 4);
  assert.match(calls[0]!.sql, /public\.chat_state[\s\S]+FOR SHARE/);
  assert.match(calls[1]!.sql, /public\.users[\s\S]+FOR SHARE/);
  assert.match(calls[2]!.sql, /app_private\.subscription_plan/);
  assertJsonbParameter(calls[3]?.values[6], { subscription_days: 14 });
});

test("upsertInvoiceToken preserves explicit SBP payment fields", async () => {
  const { query, calls } = createTaggedQueryStub([[{chat_id:"101", user_id:"owner"}], [{user_id:"owner"}], [{user_id:"owner", full_active:false}], [
    {
      token: "inv-sbp-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: null,
      turn_no: null,
      scene_turn_no: null,
      payload_json: { subscription_days: 14 },
      sku: "payment_plan_2",
      payment_source: "sbp",
      amount: 299,
      currency: "RUB",
      checkout_url: null,
      external_payment_id: null,
      amount_xtr: null,
      telegram_invoice_payload: null,
      expires_at: "2026-08-14T10:00:00.000Z",
      telegram_invoice_message_id: null,
      invoice_link: null,
      stored: true,
      invoice_title: "Plan",
      invoice_description: "Desc",
      invoice_label: "Label",
      invoice_button_text: "Button",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  await repository.upsertInvoiceToken({
    token: "inv-sbp-1",
    kind: "invoice_payload",
    chat_id: 101,
    scene_session_id: null,
    turn_no: null,
    scene_turn_no: null,
    payload_json: { subscription_days: 14 },
    action_kind: "subscription_payment",
    sku: "payment_plan_2",
    payment_source: "sbp",
    amount: 299,
    currency: "RUB",
    amount_xtr: null,
    telegram_invoice_payload: null,
    checkout_url: null,
    expires_at: "2026-08-14T10:00:00.000Z",
    invoice_title: "Plan",
    invoice_description: "Desc",
    invoice_label: "Label",
    invoice_button_text: "Button",
  });

  assert.match(calls[0]!.sql, /public\.chat_state[\s\S]+FOR SHARE/);
  assert.match(calls[1]!.sql, /public\.users[\s\S]+FOR SHARE/);
  assert.match(calls[2]!.sql, /app_private\.subscription_plan/);
  assert.equal(calls[3]?.values[9], "sbp");
  assert.equal(calls[3]?.values[10], 299);
  assert.equal(calls[3]?.values[11], "RUB");
  assert.equal(calls[3]?.values[12], null);
});

test("upsertInvoiceToken rejects missing derived payment fields and corrupt payload", async () => {
  const repository = new MediaCommerceRepository(createTaggedQueryStub().query as never);
  const input = {
    token: "inv-1",
    kind: "invoice_payload",
    chat_id: 101,
    scene_session_id: null,
    turn_no: null,
    scene_turn_no: null,
    payload_json: { subscription_days: 14 },
    action_kind: "subscription_payment",
    sku: "payment_plan_2",
    payment_source: "stars",
    amount: 100,
    currency: "XTR",
    amount_xtr: 100,
    telegram_invoice_payload: "inv-1",
    checkout_url: null,
    expires_at: "2026-08-14T10:00:00.000Z",
    invoice_title: "Plan",
    invoice_description: "Desc",
    invoice_label: "Label",
    invoice_button_text: "Button",
  } as const;

  await assert.rejects(
    () => repository.upsertInvoiceToken({
      ...input,
      payment_source: undefined as never,
    }),
    MediaRepositoryContractError,
  );
  await assert.rejects(
    () => repository.upsertInvoiceToken({
      ...input,
      amount: undefined as never,
    }),
    MediaRepositoryContractError,
  );
  await assert.rejects(
    () => repository.upsertInvoiceToken({
      ...input,
      currency: undefined as never,
    }),
    MediaRepositoryContractError,
  );
  await assert.rejects(
    () => repository.upsertInvoiceToken({
      ...input,
      payload_json: "not-json" as never,
    }),
    MediaRepositoryContractError,
  );
});

test("upsertInvoiceTokens delegates to media_upsert_invoice_tokens", async () => {
  const { query, calls } = createTaggedQueryStub([[{chat_id:"101", user_id:"owner"}], [{user_id:"owner"}], [{user_id:"owner", full_active:false}], [
    {
      token: "inv-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: null,
      turn_no: null,
      scene_turn_no: null,
      payload_json: { subscription_days: 14 },
      sku: "payment_plan_2",
      amount_xtr: 100,
      telegram_invoice_payload: "inv-1",
      checkout_url: null,
      expires_at: "2026-08-14T10:00:00.000Z",
      telegram_invoice_message_id: null,
      invoice_link: null,
      stored: true,
      invoice_title: "Plan 1",
      invoice_description: "Desc 1",
      invoice_label: "Label 1",
      invoice_button_text: "Button 1",
    },
    {
      token: "inv-2",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: null,
      turn_no: null,
      scene_turn_no: null,
      payload_json: { subscription_days: 30 },
      sku: "payment_plan_2",
      amount_xtr: 200,
      telegram_invoice_payload: "inv-2",
      checkout_url: null,
      expires_at: "2026-08-14T10:00:00.000Z",
      telegram_invoice_message_id: null,
      invoice_link: null,
      stored: false,
      invoice_title: "Plan 2",
      invoice_description: "Desc 2",
      invoice_label: "Label 2",
      invoice_button_text: "Button 2",
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.upsertInvoiceTokens([
    {
      token: "inv-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: null,
      turn_no: null,
      scene_turn_no: null,
      payload_json: { subscription_days: 14 },
      action_kind: "subscription_payment",
      sku: "payment_plan_2",
      payment_source: "stars",
      amount: 100,
      currency: "XTR",
      amount_xtr: 100,
      telegram_invoice_payload: "inv-1",
      checkout_url: null,
      expires_at: "2026-08-14T10:00:00.000Z",
      invoice_title: "Plan 1",
      invoice_description: "Desc 1",
      invoice_label: "Label 1",
      invoice_button_text: "Button 1",
    },
    {
      token: "inv-2",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: null,
      turn_no: null,
      scene_turn_no: null,
      payload_json: "{\"subscription_days\":30}" as never,
      action_kind: "subscription_payment",
      sku: "payment_plan_2",
      payment_source: "stars",
      amount: 200,
      currency: "XTR",
      amount_xtr: 200,
      telegram_invoice_payload: "inv-2",
      checkout_url: null,
      expires_at: "2026-08-14T10:00:00.000Z",
      invoice_title: "Plan 2",
      invoice_description: "Desc 2",
      invoice_label: "Label 2",
      invoice_button_text: "Button 2",
    },
  ]);

  assert.equal(result.length, 2);
  assert.equal(result[0]?.token, "inv-1");
  assert.equal(result[1]?.token, "inv-2");
  assert.match(calls[0]!.sql, /public\.chat_state[\s\S]+FOR SHARE/);
  assert.match(calls[1]!.sql, /public\.users[\s\S]+FOR SHARE/);
  assert.match(calls[2]!.sql, /app_private\.subscription_plan/);
  assert.match(calls[3]?.sql ?? "", /FROM public\.media_upsert_invoice_tokens\(/u);
  assertJsonbParameter(calls[3]?.values[0], [
    {
      token: "inv-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: null,
      turn_no: null,
      scene_turn_no: null,
      payload_json: { subscription_days: 14 },
      action_kind: "subscription_payment",
      sku: "payment_plan_2",
      payment_source: "stars",
      amount: 100,
      currency: "XTR",
      amount_xtr: 100,
      telegram_invoice_payload: "inv-1",
      checkout_url: null,
      expires_at: "2026-08-14T10:00:00.000Z",
      invoice_title: "Plan 1",
      invoice_description: "Desc 1",
      invoice_label: "Label 1",
      invoice_button_text: "Button 1",
    },
    {
      token: "inv-2",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: null,
      turn_no: null,
      scene_turn_no: null,
      payload_json: { subscription_days: 30 },
      action_kind: "subscription_payment",
      sku: "payment_plan_2",
      payment_source: "stars",
      amount: 200,
      currency: "XTR",
      amount_xtr: 200,
      telegram_invoice_payload: "inv-2",
      checkout_url: null,
      expires_at: "2026-08-14T10:00:00.000Z",
      invoice_title: "Plan 2",
      invoice_description: "Desc 2",
      invoice_label: "Label 2",
      invoice_button_text: "Button 2",
    },
  ]);
});

test("storePanel delegates to media_store_panel function and preserves result shape", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      chat_id: 101,
      n: 5,
      scene_session_id: "scene-1",
      scene_turn_no: 2,
      media_signature: "room_close",
      price_required: 10,
      panel_message_id: 777,
      stored_count: 1,
      invoice_rows_updated: 1,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.storePanel({
    chat_id: 101,
    scene_session_id: "scene-1",
    turn_no: 5,
    scene_turn_no: 2,
    media_signature: "room_close",
    panel_message_id: 777,
    price_xtr: 10,
    invoice_token: "inv-1",
    invoice_link: "https://example.com/invoice",
    panel_text: "panel",
    panel_entities_json: [],
  });

  assert.equal(result.stored_count, 1);
  assert.equal(result.invoice_rows_updated, 1);
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_store_panel\(/u);
  assertJsonbParameter(calls[0]?.values[10], []);
});

test("loadMediaContext sends panel_entities_json as jsonb array parameter", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      chat_id: 101,
      scene_session_id: "scene-yufi",
      turn_no: 5,
      scene_turn_no: 2,
      media_signature: "villa_hall_close",
      current_uuid: null,
      target_message_id: 777,
      base_price_xtr: 10,
      action_kind: "photo_request",
      requested_action: "photo_request",
      invoice_token: null,
      force_deliver_after_payment: false,
      paid_access_mode: null,
      callback_valid: true,
      panel_text: "panel",
      panel_entities_json: [],
      subscription_active: false,
      subscription_sku: null,
      subscription_until: null,
      delivered_in_scene: 0,
      total_available: 0,
      unseen_available: 0,
      unlocked_items_json: [],
      next_unseen_json: null,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  await repository.loadMediaContext({
    chat_id: 101,
    scene_session_id: "scene-yufi",
    turn_no: 5,
    scene_turn_no: 2,
    media_signature: "villa_hall_close",
    current_uuid: null,
    target_message_id: 777,
    base_price_xtr: 10,
    action_kind: "photo_request",
    requested_action: "photo_request",
    invoice_token: null,
    force_deliver_after_payment: false,
    paid_access_mode: null,
    callback_valid: true,
    panel_text: "panel",
    panel_entities_json: [{ type: "italic", offset: 0, length: 5 }],
  });

  assertJsonbParameter(calls[0]?.values[15], [
    { type: "italic", offset: 0, length: 5 },
  ]);
});

test("storePhotoEvent delegates to media_store_photo_event function", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      stored_count: 1,
      chat_id: 101,
      scene_session_id: "scene-1",
      n: 5,
      scene_turn_no: 2,
      media_signature: "room_close",
      panel_message_id: 777,
      price_required: 10,
      invoice_rows_updated: 1,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.storePhotoEvent({
    chat_id: 101,
    scene_session_id: "scene-1",
    turn_no: 5,
    scene_turn_no: 2,
    event_type: "media.photo.unlocked.paid",
    media_signature: "room_close",
    uuid: "u-1",
    panel_message_id: 777,
    price_xtr: 10,
    access_mode: "paid",
    action_kind: "photo_payment",
    fulfillment_invoice_token: "inv-1",
    next_invoice_token: "inv-2",
    next_invoice_link: "https://example.com/next",
    price_required: 10,
  });

  assert.equal(result.stored_count, 1);
  assert.match(calls[0]?.sql ?? "", /FROM public\.media_store_photo_event\(/u);
});

test("markInvoicePaid delegates to media_mark_invoice_paid function", async () => {
  const { query, calls } = createTaggedQueryStub([[{user_id:"owner"}], [], [
    {
      token: "inv-1",
      kind: "invoice_payload",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: {},
      status: "paid",
      action_kind: "photo_payment",
      sku: "payment_media_1",
      amount_xtr: 10,
      telegram_invoice_message_id: 777,
    },
  ], []]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.markInvoicePaid({
    token: "inv-1",
    chat_id: 101,
    expected_kind: "invoice_payload",
    expected_action_kind: "photo_payment",
    telegram_payment_charge_id: "tg-charge",
    provider_payment_charge_id: "provider-charge",
    payment_currency: "XTR",
    payment_total_amount: 10,
  });

  assert.equal(result?.status, "paid");
  assert.match(calls[0]!.sql, /public\.chat_state[\s\S]+FOR UPDATE/);
  assert.match(calls[1]!.sql, /app_private\.lock_account_owner/);
  assert.match(calls[2]!.sql, /FROM public\.media_mark_invoice_paid\(/u);
  assert.match(calls[3]!.sql, /app_private\.competing_credit_payment/);
});

test("recordSbpProviderEvent delegates to media_record_sbp_provider_event function", async () => {
  const { query, calls } = createTaggedQueryStub([[{ updated_count: 1 }]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.recordSbpProviderEvent({
    external_payment_id: "platega-1",
    provider_status: "CHARGEBACKED",
    provider_amount: 199.75,
    provider_currency: "RUB",
    provider_payment_method: 7,
  });

  assert.equal(result, 1);
  assert.match(calls[0]?.sql ?? "", /SELECT public\.media_record_sbp_provider_event\(/u);
  assert.deepEqual(calls[0]?.values, [
    "platega-1",
    "CHARGEBACKED",
    199.75,
    "RUB",
    7,
  ]);
});

test("activateSubscription delegates to media_activate_subscription function", async () => {
  const { query, calls } = createTaggedQueryStub([[{ activated_count: 1 }]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.activateSubscription({
    payment_token: "inv-1",
    chat_id: 101,
    subscription_sku: "payment_plan_2",
    subscription_days: 14,
  });

  assert.equal(result, 1);
  assert.match(calls[0]?.sql ?? "", /SELECT public\.media_activate_subscription\(/u);
});

test("activateSceneAccess delegates to media_activate_scene_access function", async () => {
  const { query, calls } = createTaggedQueryStub([[{ activated_count: 1 }]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.activateSceneAccess({
    payment_token: "inv-scene-pass",
    chat_id: 101,
    scene_session_id: "scene-1",
    scene_access_sku: "payment_action_2",
  });

  assert.equal(result, 1);
  assert.match(calls[0]?.sql ?? "", /SELECT public\.media_activate_scene_access\(/u);
});

test("loadSceneAccessStatus reads active scene and pass state", async () => {
  const { query, calls } = createTaggedQueryStub([[
    {
      chat_id: 101,
      scene_session_id: "scene-1",
      active_scene_session_id: "scene-1",
      subscription_active: false,
      scene_access_active: true,
      scene_is_active: true,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);

  const result = await repository.loadSceneAccessStatus({
    chat_id: 101,
    scene_session_id: "scene-1",
  });

  assert.equal(result?.scene_access_active, true);
  assert.equal(result?.scene_is_active, true);
  assert.match(calls[0]?.sql ?? "", /FROM public\.chat_state cs/u);
  assert.match(calls[0]?.sql ?? "", /JOIN public\.users account/u);
  assert.match(calls[0]?.sql ?? "", /account\.subscription_until/u);
});

test("required media RPCs reject zero-row contract violations", async () => {
  const baseScene = {
    chat_id: 101,
    scene_session_id: "scene-1",
    turn_no: 5,
    scene_turn_no: 2,
    media_signature: "signature",
  };
  const operations = [
    async () => {
      const { query } = createTaggedQueryStub([[]]);
      return new MediaCommerceRepository(query as never).loadOfferStats({
        ...baseScene,
        base_price_xtr: 10,
        should_offer: true,
      });
    },
    async () => {
      const { query } = createTaggedQueryStub([[]]);
      return new MediaCommerceRepository(query as never).loadMediaContext({
        ...baseScene,
        base_price_xtr: 10,
        current_uuid: null,
        target_message_id: 777,
        action_kind: "photo_request",
        requested_action: "photo_request",
        invoice_token: null,
        force_deliver_after_payment: false,
        paid_access_mode: null,
        callback_valid: true,
        panel_text: null,
        panel_entities_json: [],
      });
    },
    async () => {
      const { query } = createTaggedQueryStub([[]]);
      return new MediaCommerceRepository(query as never).storePanel({
        ...baseScene,
        panel_message_id: 777,
        price_xtr: 10,
        invoice_token: null,
        invoice_link: null,
        panel_text: null,
        panel_entities_json: [],
      });
    },
    async () => {
      const { query } = createTaggedQueryStub([[]]);
      return new MediaCommerceRepository(query as never).storePhotoEvent({
        ...baseScene,
        event_type: "photo.sent",
        uuid: "u1",
        panel_message_id: 777,
        price_xtr: 10,
        access_mode: "paid",
        action_kind: "photo_request",
        fulfillment_invoice_token: "invoice-1",
        next_invoice_token: null,
        next_invoice_link: null,
        price_required: 10,
      });
    },
    async () => {
      const { query } = createTaggedQueryStub([[]]);
      return new MediaCommerceRepository(query as never).finalizeFreePhotoUnlock({
        ...baseScene,
        token: "free-token",
        uuid: "u1",
        panel_message_id: 777,
      });
    },
  ];

  for (const operation of operations) {
    await assert.rejects(
      operation,
      (error: unknown) => error instanceof Error && "code" in error
        && error.code === "media_repository_contract_violation",
    );
  }
});

test("SBP safety repository methods delegate to dedicated RPCs", async () => {
  const { query, calls } = createTaggedQueryStub([
    [{ updated_count: 1 }],
    [{ updated_count: 1 }],
    [{ updated_count: 1 }],
  ]);
  const repository = new MediaCommerceRepository(query as never);

  assert.equal(await repository.markSbpCheckoutCreationUncertain("token", 101), 1);
  assert.equal(await repository.markSbpInvoiceCanceled("external-1"), 1);
  assert.equal(await repository.recordSbpStatusConflict("external-1", "CONFIRMED"), 1);
  assert.match(calls[0]?.sql ?? "", /media_mark_sbp_checkout_creation_uncertain/u);
  assert.match(calls[1]?.sql ?? "", /media_mark_sbp_invoice_canceled/u);
  assert.match(calls[2]?.sql ?? "", /media_record_sbp_status_conflict/u);
});


test("loadCallbackTokens skips SQL on empty input", async () => {
  const { query, calls } = createTaggedQueryStub();
  const repository = new MediaCommerceRepository(query as never);
  assert.deepEqual(await repository.loadCallbackTokens([], 101), []);
  assert.equal(calls.length, 0);
});

test("loadCallbackTokens uses one ordered SQL for found, missing and repeated tokens", async () => {
  const found = {
    requested_token: "cb-1",
    token: "cb-1",
    kind: "button_callback",
    chat_id: 101,
    scene_session_id: "scene-1",
    turn_no: 5,
    payload_json: '{"current_uuid":"u-1"}',
    status: "active",
    action_kind: "photo_request",
    expires_at: "2030-01-01T00:00:00.000Z",
    found: true,
  };
  const missing = {
    requested_token: "missing",
    token: null,
    kind: null,
    chat_id: null,
    scene_session_id: null,
    turn_no: null,
    payload_json: null,
    status: null,
    action_kind: null,
    expires_at: null,
    found: false,
  };
  const { query, calls } = createTaggedQueryStub([[found, missing, found]]);
  const repository = new MediaCommerceRepository(query as never);
  const result = await repository.loadCallbackTokens(["cb-1", "missing", "cb-1"], 101);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.sql, /jsonb_array_elements_text/u);
  assert.match(calls[0]!.sql, /WITH ORDINALITY/u);
  assert.match(calls[0]!.sql, /CROSS JOIN LATERAL public\.media_load_interaction_token/u);
  assert.match(calls[0]!.sql, /ORDER BY requested\.position/u);
  assertJsonbParameter(calls[0]!.values[0], ["cb-1", "missing", "cb-1"]);
  assert.equal(calls[0]!.values[1], 101);
  assert.deepEqual(result.map((row) => [row.token, row.found]), [
    ["cb-1", true], [null, false], ["cb-1", true],
  ]);
  assert.deepEqual(result[0]!.payload_json, { current_uuid: "u-1" });
  assert.equal(result[1]!.payload_json, null);
});

test("loadCallbackTokens rejects corrupt stored payload_json", async () => {
  const { query } = createTaggedQueryStub([[
    {
      requested_token: "cb-bad",
      token: "cb-bad",
      kind: "button_callback",
      chat_id: 101,
      scene_session_id: "scene-1",
      turn_no: 5,
      payload_json: "not-json",
      status: "active",
      action_kind: "photo_request",
      expires_at: "2030-01-01T00:00:00.000Z",
      found: true,
    },
  ]]);
  const repository = new MediaCommerceRepository(query as never);
  await assert.rejects(() => repository.loadCallbackTokens(["cb-bad"], 101), MediaRepositoryContractError);
});
