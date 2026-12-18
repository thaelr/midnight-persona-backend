import {setMediaPlanFixture} from './support/commerceConfig.js';
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ChatAccessRepository } from "../src/application/chatAccessRepository.js";
import type { TelegramLanguage } from "../src/telegramLanguage.js";
import type { AccessContext, AccessDecisionRequest } from "../src/types.js";
import { installTestEnv, testTelegramUxCopy } from "./testEnv.js";

installTestEnv();
process.env.TURN_LIMIT ??= "20";
process.env.BUSINESS_TIME_ZONE ??= "Europe/Moscow";
process.env.TURN_LIMIT_RESET_TEXT ??= "00:00 МСК";
setMediaPlanFixture('subscriptions',[
  {
    sku: "payment_plan_2",
    days: 14,
    amount_xtr: 222,
    title: "text",
    description: "text",
    label: "text",
    button_text: "text",
  },
  {
    sku: "payment_plan_3",
    days: 30,
    amount_xtr: 333,
    title: "text",
    description: "text",
    label: "text",
    button_text: "text",
  },
],true);
setMediaPlanFixture('photos',[
  {
    sku: "payment_media_1",
    amount_xtr: 11,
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
    amount_xtr: 55,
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

const { AccessDecisionService } = await import("../src/application/telegramRouterDecision.js");
const { config } = await import("../src/config.js");

type RepositoryCall = {
  chatId: number;
  source: string | null;
  sourceUserId: number | null;
  timeZone: string;
  requestedCharacterId: number | null;
  updateSelectedCharacter: boolean;
};

type LanguageCall = {
  sourceUserId: number;
  language: TelegramLanguage;
  telegramChatId: number | null;
  navigationRevision: number | null;
};

type NavigationCall = {
  chatId: number;
  updateId: number;
  source: string;
  sourceUserId: number | null;
  expectedMenuScreen: "character_gallery" | "character_mode" | null;
  inboundMessageId: number | null;
};

type ResumeNavigationCall = {
  chatId: number;
  updateId: number;
  navigationRevision: number;
};

type DismissCall = {
  chatId: number;
  currentOfferId: string | null;
};

type MockRepository = {
  recordTelegramAcquisition: (telegramUserId: number, startParam: string) => Promise<void>;
  admitMessage: ChatAccessRepository["admitMessage"];
  calls: RepositoryCall[];
  languageCalls: LanguageCall[];
  navigationCalls: Array<NavigationCall | ResumeNavigationCall>;
  dismissCalls: DismissCall[];
  ensureAndLoadAccessContext: (
    chatId: number,
    source: string | null,
    sourceUserId: number | null,
    timeZone: string,
    requestedCharacterId?: number | null,
    updateSelectedCharacter?: boolean,
  ) => Promise<AccessContext>;
  setTelegramLanguage: (
    sourceUserId: number,
    language: TelegramLanguage,
    telegramChatId?: number | null,
    navigationRevision?: number | null,
  ) => Promise<string | null>;
  registerTelegramNavigation: (
    input: NavigationCall,
  ) => Promise<{
    accepted: boolean;
    reason: "accepted" | "duplicate" | "stale_update" | "stale_menu";
    navigation_revision: number;
    active_menu_screen: string | null;
    active_menu_message_id: number | null;
    active_menu_media_message_ids: number[];
  }>;
  resumeTelegramNavigation: (
    input: ResumeNavigationCall,
  ) => Promise<{
    accepted: boolean;
    reason: "accepted" | "duplicate" | "stale_update" | "stale_menu";
    navigation_revision: number;
    active_menu_screen: string | null;
    active_menu_message_id: number | null;
    active_menu_media_message_ids: number[];
  }>;
  observeTelegramUpdate: () => Promise<number>;
  popActiveSubscriptionOffer: (
    chatId: number,
    currentOfferId: string | null,
  ) => Promise<number | null>;
};

function sceneFingerprint(id: string): string {
  return createHash("sha256").update(id, "utf8").digest("hex").slice(0, 32);
}

function buildAccessContext(
  overrides: Partial<AccessContext> = {},
): AccessContext {
  return {
    chat_id: 101,
    telegram_chat_id: 101,
    user_id: "u0000001",
    character_i: 1,
    source: "telegram",
    source_user_id: 202,
    language: null,
    language_confirmed_at: null,
    terms_accepted_at: "2026-08-01T10:00:00.000Z",
    subscription_sku: null,
    subscription_until: null,
    subscription_active: false,
    active_scene_session_id: null,
    active_scene_exists: false,
    scene_access_active: false,
    video_pass_active: false,
    free_fast_scene_skips: 0,
    free_scene_unlocks: 0,
    free_photo_unlocks: 0,
    turns_today: 0,
    scene_turn_no: -1,
    selected_character_i: 1,
    active_menu_screen: null,
    active_menu_message_id: null,
    ...overrides,
  };
}

function buildRequest(
  overrides: Partial<AccessDecisionRequest> = {},
): AccessDecisionRequest {
  return {
    chat_id: 101,
    source: "telegram",
    update_id: 555,
    source_user_id: 202,
    route_target: null,
    event_type: "message.text.received",
    message_type: "text",
    user_message: "hello",
    command: null,
    inbound_message_id: 12,
    callback_data: null,
    callback_query_id: null,
    pre_checkout_query_id: null,
    invoice_payload: null,
    telegram_payment_charge_id: null,
    provider_payment_charge_id: null,
    payment_currency: null,
    payment_total_amount: null,
    reachability_status: null,
    telegram_chat_status: null,
    character_i: 1,
    scene_mode: "roleplay",
    ...overrides,
  };
}

function createService(
  context: AccessContext = buildAccessContext(),
  options: {
    throwOnCall?: boolean;
    dismissMessageId?: number | null;
    navigationResult?: {
      accepted: boolean;
      reason: "accepted" | "duplicate" | "stale_update" | "stale_menu";
      navigation_revision: number;
    };
    languageUpdateStale?: boolean;
  } = {},
) {
  const calls: RepositoryCall[] = [];
  const languageCalls: LanguageCall[] = [];
  const navigationCalls: Array<NavigationCall | ResumeNavigationCall> = [];
  const dismissCalls: DismissCall[] = [];
  const repository: MockRepository = {
    calls,
    languageCalls,
    navigationCalls,
    dismissCalls,
    async recordTelegramAcquisition() {},
    async admitMessage(_userId, _chatId, _messageKey, _timeZone, limit) { return { limit, fast: false, allowed: context.subscription_active || context.scene_access_active || context.turns_today < limit, turnsToday: context.turns_today, subscriptionActive: context.subscription_active, sceneAccessActive: context.scene_access_active }; },
    async ensureAndLoadAccessContext(
      chatId,
      source,
      sourceUserId,
      timeZone,
      requestedCharacterId = null,
      updateSelectedCharacter = false,
    ) {
      calls.push({
        chatId,
        source,
        sourceUserId,
        timeZone,
        requestedCharacterId,
        updateSelectedCharacter,
      });
      if (options.throwOnCall) {
        throw new Error("Repository should not be called");
      }
      return context;
    },
    async setTelegramLanguage(
      sourceUserId,
      language,
      telegramChatId = null,
      navigationRevision = null,
    ) {
      languageCalls.push({
        sourceUserId,
        language,
        telegramChatId,
        navigationRevision,
      });
      if (options.throwOnCall) {
        throw new Error("Repository should not be called");
      }
      if (options.languageUpdateStale) return null;
      return "2026-10-30T00:00:00.000Z";
    },
    async registerTelegramNavigation(input) {
      navigationCalls.push(input);
      return {
        accepted: options.navigationResult?.accepted ?? true,
        reason: options.navigationResult?.reason ?? "accepted",
        navigation_revision:
          options.navigationResult?.navigation_revision ?? input.updateId,
        active_menu_screen: null,
        active_menu_message_id: null,
        active_menu_media_message_ids: [],
      };
    },
    async resumeTelegramNavigation(input) {
      navigationCalls.push(input);
      return {
        accepted: options.navigationResult?.accepted ?? true,
        reason: options.navigationResult?.reason ?? "accepted",
        navigation_revision:
          options.navigationResult?.navigation_revision ?? input.navigationRevision,
        active_menu_screen: null,
        active_menu_message_id: null,
        active_menu_media_message_ids: [],
      };
    },
    async observeTelegramUpdate() {
      return 0;
    },
    async popActiveSubscriptionOffer(chatId, currentOfferId) {
      dismissCalls.push({ chatId, currentOfferId });
      return options.dismissMessageId ?? null;
    },
  };

  return {
    repository,
    service: new AccessDecisionService(repository, {
      async getTelegramCopy() {
        return testTelegramUxCopy;
      },
      async getEnabledLanguages() {
        return [
          { locale: "ru", display_name: "Русский", sort_order: 10 },
          { locale: "en", display_name: "English", sort_order: 20 },
        ];
      },
      async isEnabledLanguage(locale) {
        return locale === "ru" || locale === "en";
      },
    }),
    calls,
    languageCalls,
    navigationCalls,
    dismissCalls,
  };
}

function privateStart(text: string, updateId = 555) {
  const telegramUserId = 7_000_000_123;
  return {
    ...buildRequest(),
    chat_id: telegramUserId,
    source_user_id: telegramUserId,
    update_id: updateId,
    command: "/start",
    event_type: "command.received",
    route_target: "command",
    user_message: text,
    raw_update: {
      update_id: updateId,
      message: {
        text,
        chat: { id: telegramUserId, type: "private" },
        from: { id: telegramUserId, is_bot: false },
      },
    },
  };
}

test("records the original sender and case-sensitive start tag before navigation and access state", async () => {
  const { service, repository, navigationCalls, calls } = createService(buildAccessContext({ terms_accepted_at: null }));
  const attempts: Array<[number, string, number, number]> = [];
  repository.recordTelegramAcquisition = async (id, tag) => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    attempts.push([id, tag, navigationCalls.length, calls.length]);
  };
  const plain = await service.evaluate(privateStart("/start"));
  const tags = ["stroka", "stroka", "Post_9-", "x".repeat(64)];
  for (const [i, tag] of tags.entries()) {
    const input = privateStart(`/start ${tag}`, 556 + i);
    const result = await service.evaluate(input);
    assert.equal(result.action, plain.action);
    assert.equal(result.decision, plain.decision);
    assert.equal(result.reason, plain.reason);
  }
  assert.deepEqual(attempts, tags.map((tag, i) => [7_000_000_123, tag, i + 1, i + 1]));
});

test("ignores malformed tags, non-private messages and synthetic starts", async (t) => {
  const { service, repository } = createService();
  const record = t.mock.method(repository, "recordTelegramAcquisition");
  const original = privateStart("/start post");
  const { message } = original.raw_update;
  const withMessage = (overrides: Partial<typeof message>) => ({
    ...original, raw_update: { ...original.raw_update, message: { ...message, ...overrides } },
  });
  const ignored = [
    ...["/start", "/start ", "/start a b", "/start a.b", "/start метка", "/start@other_bot post",
      "/start a\nb", "/start a\tb", "/start post\n", `/start ${"x".repeat(65)}`].map((text) => privateStart(text)),
    { ...original, source: "web" },
    { ...original, command: "/menu" },
    { ...original, event_type: "callback_query.received" },
    { ...original, continuation_navigation_revision: 2 },
    { ...original, raw_update: { edited_message: message } },
    { ...original, raw_update: null },
    { ...original, update_id: 812 },
    { ...original, source_user_id: 42 },
    { ...original, chat_id: 42 },
    withMessage({ chat: { ...message.chat, type: "group" } }),
    withMessage({ from: { ...message.from, is_bot: true } }),
  ];
  for (const input of ignored) {
    await service.evaluate(input);
  }
  assert.equal(record.mock.callCount(), 0);
});

test("logs an acquisition failure and returns the same start decision", async (t) => {
  const { service, repository } = createService();
  const input = privateStart("/start stroka");
  const expected = await service.evaluate(input);
  const failure = Object.assign(new Error("database unavailable"), { code: "ECONNRESET" });
  t.mock.method(repository, "recordTelegramAcquisition", async () => { throw failure; });
  const warn = t.mock.fn();

  assert.deepEqual(await service.evaluate(input, { warn }), expected);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(warn.mock.calls[0]?.arguments, [{ code: "ECONNRESET" }, "Telegram acquisition recording failed"]);
});

async function withMaintenanceConfig<T>(
  enabled: boolean,
  allowedUserIds: number[],
  execute: () => Promise<T>,
): Promise<T> {
  const previousMode = config.MAINTENANCE_MODE;
  const previousAllowed = config.MAINTENANCE_ALLOWED_USER_IDS_JSON;
  config.MAINTENANCE_MODE = enabled;
  config.MAINTENANCE_ALLOWED_USER_IDS_JSON = allowedUserIds;
  try {
    return await execute();
  } finally {
    config.MAINTENANCE_MODE = previousMode;
    config.MAINTENANCE_ALLOWED_USER_IDS_JSON = previousAllowed;
  }
}

test("Telegram language_code is ignored and a new user must choose explicitly", async () => {
  const { service, calls, languageCalls } = createService(buildAccessContext({
    language: null,
    language_confirmed_at: null,
    terms_accepted_at: null,
  }));

  const result = await service.evaluate(buildRequest({
    command: "/start",
    event_type: "command.received",
    message_type: "command",
    user_message: null,
    raw_update: { message: { from: { id: 202, language_code: "en" } } },
  }));

  assert.equal(result.action, "show_language_selector");
  assert.equal(result.reason, "language_selection_required");
  assert.equal(calls.length, 1);
  assert.equal(languageCalls.length, 0);
});

test("/language opens the selector without changing an active account", async () => {
  const { service, languageCalls } = createService(buildAccessContext({
    language: "ru",
    language_confirmed_at: "2026-10-29T00:00:00.000Z",
  }));

  const result = await service.evaluate(buildRequest({
    command: "/language",
    event_type: "command.received",
    message_type: "command",
    user_message: null,
  }));

  assert.equal(result.action, "show_language_selector");
  assert.equal(result.allowed, true);
  assert.equal(languageCalls.length, 0);
});

test("language selection persists explicitly and continues to terms", async () => {
  const { service, languageCalls } = createService(buildAccessContext({
    language: null,
    language_confirmed_at: null,
    terms_accepted_at: null,
  }));

  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "language_select:en",
    callback_query_id: "language-callback",
    user_message: null,
  }));

  assert.deepEqual(languageCalls, [{
    sourceUserId: 202,
    language: "en",
    telegramChatId: 101,
    navigationRevision: 555,
  }]);
  assert.equal(result.language, "en");
  assert.equal(result.language_confirmed_at, "2026-10-30T00:00:00.000Z");
  assert.equal(result.action, "show_terms_gate");
  assert.equal(result.reason, "language_selected_terms_required");
});

test("language selection after onboarding continues with start routing", async () => {
  const { service } = createService(buildAccessContext({
    language: "ru",
    language_confirmed_at: "2026-10-29T00:00:00.000Z",
  }));

  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "language_select:en",
    callback_query_id: "language-callback",
    user_message: null,
  }));

  assert.equal(result.action, "show_character_gallery");
  assert.equal(result.allowed, true);
  assert.equal(result.language, "en");
  assert.equal(result.reason, "language_updated_start");
});

test("language selection with an active scene follows the start reset guard", async () => {
  const { service } = createService(buildAccessContext({
    language: "ru",
    language_confirmed_at: "2026-10-29T00:00:00.000Z",
    active_scene_exists: true,
    active_scene_session_id: "scene-active",
  }));

  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "language_select:en",
    callback_query_id: "language-callback",
    user_message: null,
  }));

  assert.equal(result.action, "show_newscene_confirm");
  assert.equal(result.language, "en");
  assert.equal(result.reason, "language_updated_start_requires_scene_reset");
});

test("syntactically valid old callbacks cannot select a disabled database language", async () => {
  const { service, languageCalls } = createService(buildAccessContext());
  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "language_select:de",
    callback_query_id: "language-callback",
    user_message: null,
  }));

  assert.equal(result.action, "ignore");
  assert.equal(result.reason, "language_selection_invalid");
  assert.equal(languageCalls.length, 0);
});

test("a legacy terms callback cannot bypass required language selection", async () => {
  const { service } = createService(buildAccessContext({
    language: null,
    language_confirmed_at: null,
    terms_accepted_at: null,
  }));

  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "terms_accept:start",
    callback_query_id: "terms-callback",
    user_message: null,
  }));

  assert.equal(result.action, "show_language_selector");
  assert.equal(result.reason, "language_selection_required");
});

test("maintenance blocks messages and callbacks before repository access", async () => {
  await withMaintenanceConfig(true, [], async () => {
    for (const request of [
      buildRequest(),
      buildRequest({
        event_type: "callback_query.received",
        callback_data: "btn_old_payment",
        callback_query_id: "callback-1",
        user_message: null,
      }),
      buildRequest({ source_user_id: null }),
    ]) {
      const { service, calls, dismissCalls } = createService(buildAccessContext(), {
        throwOnCall: true,
      });
      const result = await service.evaluate(request);
      assert.equal(result.action, "show_maintenance");
      assert.equal(result.allowed, false);
      assert.equal(result.text, "Maintenance");
      assert.equal(result.reason, "maintenance_mode");
      assert.equal(calls.length, 0);
      assert.equal(dismissCalls.length, 0);
    }
  });
});

test("maintenance whitelist preserves full user access", async () => {
  await withMaintenanceConfig(true, [202], async () => {
    const { service, calls } = createService(buildAccessContext({ turns_today: 1 }));
    const result = await service.evaluate(buildRequest({ source_user_id: 202 }));
    assert.equal(result.action, "run_scene_core");
    assert.equal(result.allowed, true);
    assert.equal(calls.length, 1);
  });
});

test("disabled maintenance preserves ordinary behavior", async () => {
  await withMaintenanceConfig(false, [], async () => {
    const { service, calls } = createService(buildAccessContext({ turns_today: 1 }));
    const result = await service.evaluate(buildRequest({ source_user_id: null }));
    assert.equal(result.action, "run_scene_core");
    assert.equal(result.allowed, true);
    assert.equal(calls.length, 1);
  });
});

test("maintenance does not block payment events or chat status updates", async () => {
  await withMaintenanceConfig(true, [], async () => {
    for (const eventType of [
      "payment.pre_checkout.received",
      "payment.success.received",
      "my_chat_member.updated",
    ]) {
      const { service, calls } = createService(buildAccessContext(), { throwOnCall: true });
      const result = await service.evaluate(buildRequest({
        event_type: eventType,
        source_user_id: null,
        user_message: null,
      }));
      assert.notEqual(result.action, "show_maintenance");
      assert.equal(calls.length, 0);
    }
  });
});

test("returns show_terms_gate when terms are not accepted", async () => {
  const { service, calls } = createService(
    buildAccessContext({
      language: "ru",
      language_confirmed_at: "2026-10-29T00:00:00.000Z",
      terms_accepted_at: null,
      turns_today: 3,
    }),
  );

  const result = await service.evaluate(buildRequest());

  assert.equal(result.action, "show_terms_gate");
  assert.equal(result.decision, "show_terms_gate");
  assert.equal(result.allowed, false);
  assert.equal(result.post_accept_intent, "start");
  assert.equal(result.terms_offer_url, "https://offer.example/terms");
  assert.equal(result.reason, "terms_not_accepted");
  assert.equal(calls.length, 1);
});

test("returns show_terms_gate for /start with active scene when terms are not accepted", async () => {
  const { service, calls } = createService(
    buildAccessContext({
      language: "ru",
      language_confirmed_at: "2026-10-29T00:00:00.000Z",
      terms_accepted_at: null,
      scene_turn_no: 3,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/start",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
  );

  assert.equal(result.intent, "scene_start");
  assert.equal(result.action, "show_terms_gate");
  assert.equal(result.decision, "show_terms_gate");
  assert.equal(result.allowed, false);
  assert.equal(result.post_accept_intent, "start");
  assert.equal(result.reason, "terms_not_accepted");
  assert.equal(calls.length, 1);
});

test("returns show_character_gallery for /start after terms are accepted", async () => {
  const { service, calls } = createService(
    buildAccessContext({
      active_menu_screen: "character_gallery",
      active_menu_message_id: 88,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/start",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
  );

  assert.equal(result.intent, "scene_start");
  assert.equal(result.action, "show_character_gallery");
  assert.equal(result.allowed, true);
  assert.equal(result.active_menu_screen, "character_gallery");
  assert.equal(result.active_menu_message_id, 88);
  assert.equal(calls.length, 1);
});

test("returns show_newscene_confirm for /start when a scene is active", async () => {
  const { service, calls } = createService(
    buildAccessContext({
      active_scene_session_id: "scene-1",
      active_scene_exists: true,
      scene_turn_no: 3,
      active_menu_screen: null,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/start",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
  );

  assert.equal(result.intent, "scene_start");
  assert.equal(result.action, "show_newscene_confirm");
  assert.equal(result.decision, "noop");
  assert.equal(result.allowed, true);
  assert.equal(result.reason, "scene_start_requires_scene_reset");
  assert.equal(calls.length, 1);
});

test("returns show_character_gallery for /menu after terms are accepted", async () => {
  const { service, calls } = createService();

  const result = await service.evaluate(
    buildRequest({
      command: "/menu",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
  );

  assert.equal(result.intent, "menu");
  assert.equal(result.action, "show_character_gallery");
  assert.equal(result.allowed, true);
  assert.equal(calls.length, 1);
});

test("opens /menu without resetting the active character scene", async () => {
  const { service, calls } = createService(
    buildAccessContext({
      scene_turn_no: 3,
      active_menu_screen: null,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/menu",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
  );

  assert.equal(result.intent, "menu");
  assert.equal(result.action, "show_character_gallery");
  assert.equal(result.allowed, true);
  assert.equal(result.reason, "menu");
  assert.equal(calls.length, 1);
});

test("treats /newscene as unknown command", async () => {
  const { service, calls } = createService(buildAccessContext(), {
    throwOnCall: true,
  });

  const result = await service.evaluate(
    buildRequest({
      command: "/newscene",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
  );

  assert.equal(result.intent, "unknown_command");
  assert.equal(result.action, "ignore");
  assert.equal(result.allowed, false);
  assert.equal(result.decision, "noop");
  assert.equal(calls.length, 0);
});

test("returns allow_scene for active subscription", async () => {
  const { service } = createService(
    buildAccessContext({
      subscription_active: true,
      subscription_sku: "payment_plan_2",
      subscription_until: "2026-08-20T10:00:00.000Z",
      turns_today: 99,
    }),
  );

  const result = await service.evaluate(buildRequest());

  assert.equal(result.action, "run_scene_core");
  assert.equal(result.decision, "allow_scene");
  assert.equal(result.allowed, true);
  assert.equal(result.subscription_active, true);
  assert.equal(result.reason, "subscription_active");
});

test("returns allow_scene within daily limit", async () => {
  const { service } = createService(buildAccessContext({ turns_today: 5 }));

  const result = await service.evaluate(buildRequest());

  assert.equal(result.action, "run_scene_core");
  assert.equal(result.decision, "allow_scene");
  assert.equal(result.allowed, true);
  assert.equal(result.reason, "within_daily_limit");
});

test("returns subscription offer when daily limit is exhausted on message 21", async () => {
  const { service } = createService(
    buildAccessContext({
      active_scene_session_id: "scene-1",
      active_scene_exists: true,
      scene_turn_no: 3,
      turns_today: 20,
    }),
  );

  const result = await service.evaluate(buildRequest());

  assert.equal(result.action, "show_subscription_offer");
  assert.equal(result.decision, "show_subscription_offer");
  assert.equal(result.allowed, false);
  assert.equal(result.subscription_offer_reason, "daily_turn_limit");
  assert.equal(result.reason, "daily_turn_limit_reached");
  assert.equal(result.scene_session_id, "scene-1");
  assert.equal(result.active_scene_session_id, "scene-1");
  assert.equal(result.scene_turn_no, 3);
});

test("Telegram reports the effective Fast quota on both sides of the boundary", async () => {
  const {service, repository} = createService(buildAccessContext());
  for (const allowed of [true, false]) {
    repository.admitMessage = async () => ({
      allowed, limit: 17, fast: true, turnsToday: 17, subscriptionActive: false, sceneAccessActive: false,
    });
    const result = await service.evaluate(buildRequest());
    assert.equal(result.allowed, allowed);
    assert.equal(result.turn_limit, 17);
    assert.equal(result.turns_today, 17);
    assert.equal(result.reason, allowed ? "within_daily_limit" : "daily_turn_limit_reached");
  }
});

test("returns allow_scene when current scene is unlocked", async () => {
  const { service } = createService(
    buildAccessContext({
      active_scene_session_id: "scene-1",
      scene_access_active: true,
      turns_today: 99,
    }),
  );

  const result = await service.evaluate(buildRequest());

  assert.equal(result.action, "run_scene_core");
  assert.equal(result.decision, "allow_scene");
  assert.equal(result.allowed, true);
  assert.equal(result.scene_access_active, true);
  assert.equal(result.reason, "scene_access_active");
});

test("returns subscription offer after new scene when scene unlock is gone", async () => {
  const { service } = createService(
    buildAccessContext({
      active_scene_session_id: "scene-2",
      scene_access_active: false,
      turns_today: 20,
    }),
  );

  const result = await service.evaluate(buildRequest());

  assert.equal(result.action, "show_subscription_offer");
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "daily_turn_limit_reached");
});

test("returns subscription status for /subscription with active subscription", async () => {
  const { service } = createService(
    buildAccessContext({
      subscription_active: true,
      subscription_sku: "payment_plan_2",
      subscription_until: "2026-08-15T10:00:00.000Z",
      free_photo_unlocks: 2,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/subscription",
      event_type: "command.received",
      message_type: "command",
    }),
  );

  assert.equal(result.action, "show_subscription_status");
  assert.equal(result.decision, "show_subscription_status");
  assert.equal(result.allowed, true);
  assert.equal(result.text, "Gifts:\n• 2 photos\n\ntext");
});

test("returns the Full upgrade offer only for an eligible active base subscription", async () => {
  const previousVideoEnabled = config.MEDIA_VIDEO_ENABLED;
  const previousPlans = config.MEDIA_SUBSCRIPTION_PLANS_JSON;
  config.MEDIA_VIDEO_ENABLED = true;
  config.MEDIA_SUBSCRIPTION_PLANS_JSON = [
    {
      sku: "base_plan",
      days: 14,
      tier: "base",
      amount_xtr: 200,
      title: "Base",
      description: "Base",
      label: "Base",
      button_text: "Base",
    },
    {
      sku: "full_plan",
      days: 30,
      tier: "full",
      amount_xtr: 500,
      title: "Full",
      description: "Full",
      label: "Full",
      button_text: "Full",
    },
  ];

  try {
    const request = buildRequest({
      command: "/subscription",
      event_type: "command.received",
      message_type: "command",
    });
    const base = await createService(buildAccessContext({
      subscription_active: true,
      subscription_sku: "base_plan",
    })).service.evaluate(request);
    assert.equal(base.action, "show_subscription_offer");
    assert.equal(base.reason, "subscription_upgrade_available");
    assert.equal(base.subscription_offer_reason, "subscription_command");

    const full = await createService(buildAccessContext({
      subscription_active: true,
      subscription_sku: "full_plan",
    })).service.evaluate(request);
    assert.equal(full.action, "show_subscription_status");

    const videoPass = await createService(buildAccessContext({
      subscription_active: true,
      subscription_sku: "base_plan",
      video_pass_active: true,
    })).service.evaluate(request);
    assert.equal(videoPass.action, "show_subscription_status");
  } finally {
    config.MEDIA_VIDEO_ENABLED = previousVideoEnabled;
    config.MEDIA_SUBSCRIPTION_PLANS_JSON = previousPlans;
  }
});

test("formats 14-day subscription plan from sku even when 4 days are left", async () => {
  const { service } = createService(
    buildAccessContext({
      subscription_active: true,
      subscription_sku: "payment_plan_2",
      subscription_until: new Date(Date.now() + 4 * 86_400_000).toISOString(),
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/subscription",
      event_type: "command.received",
      message_type: "command",
    }),
  );

  assert.equal(result.action, "show_subscription_status");
  assert.equal(result.text, "text");
});

test("formats 30-day subscription plan from sku", async () => {
  const { service } = createService(
    buildAccessContext({
      subscription_active: true,
      subscription_sku: "payment_plan_3",
      subscription_until: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/subscription",
      event_type: "command.received",
      message_type: "command",
    }),
  );

  assert.equal(result.action, "show_subscription_status");
  assert.equal(result.text, "text");
});

test("returns subscription offer for /subscription without active subscription", async () => {
  const { service } = createService(
    buildAccessContext({
      active_scene_session_id: "scene-1",
      active_scene_exists: true,
      scene_turn_no: 3,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/subscription",
      event_type: "command.received",
      message_type: "command",
    }),
  );

  assert.equal(result.action, "show_subscription_offer");
  assert.equal(result.decision, "show_subscription_offer");
  assert.equal(result.allowed, true);
  assert.equal(result.subscription_offer_reason, "subscription_command");
  assert.equal(result.scene_session_id, "scene-1");
  assert.equal(result.active_scene_session_id, "scene-1");
  assert.equal(result.scene_turn_no, 3);
});

test("preserves active scene id for /subscription when scene turn is unavailable", async () => {
  const { service } = createService(
    buildAccessContext({
      active_scene_session_id: "scene-1",
      scene_turn_no: -1,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/subscription",
      event_type: "command.received",
      message_type: "command",
    }),
  );

  assert.equal(result.scene_session_id, "scene-1");
  assert.equal(result.active_scene_session_id, "scene-1");
  assert.equal(result.scene_turn_no, null);
});

test("preserves reserved scene session on /start without treating it as started", async () => {
  const { service, calls } = createService(
    buildAccessContext({
      active_scene_session_id: "scene-1",
      scene_turn_no: -1,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/start",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
  );

  assert.equal(result.action, "show_character_gallery");
  assert.equal(result.reason, "scene_start");
  assert.equal(result.scene_session_id, "scene-1");
  assert.equal(result.active_scene_session_id, "scene-1");
  assert.equal(result.scene_turn_no, null);
  assert.equal(calls.length, 1);
});

test("resolves the selected character dialogue for character_select callback", async () => {
  const { service, calls, navigationCalls } = createService(buildAccessContext({
    chat_id: 202,
    telegram_chat_id: 101,
    character_i: 2,
    selected_character_i: 2,
  }));

  const result = await service.evaluate(
    buildRequest({
      event_type: "callback_query.received",
      callback_data: "character_select:2",
      user_message: null,
    }),
  );

  assert.equal(result.intent, "character_select");
  assert.equal(result.action, "show_character_mode_screen");
  assert.equal(result.character_i, 2);
  assert.equal(result.gallery_page, 1);
  assert.equal(result.allowed, true);
  assert.equal(typeof result.ux_copy, "object");
  assert.notEqual(result.ux_copy, null);
  assert.equal(result.chat_id, 202);
  assert.equal(result.telegram_chat_id, 101);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.requestedCharacterId, 2);
  assert.equal(calls[0]?.updateSelectedCharacter, false);
  assert.deepEqual(navigationCalls[0], {
    chatId: 101,
    updateId: 555,
    source: "telegram",
    sourceUserId: 202,
    expectedMenuScreen: "character_gallery",
    inboundMessageId: 12,
  });
  assert.equal(result.navigation_revision, 555);
  assert.equal(result.navigation_status, "accepted");
});

test("rejects an old-menu callback before loading or changing access state", async () => {
  const { service, calls, navigationCalls } = createService(
    buildAccessContext(),
    {
      throwOnCall: true,
      navigationResult: {
        accepted: false,
        reason: "stale_menu",
        navigation_revision: 12,
      },
    },
  );

  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_query_id: "old-callback",
    callback_data: "character_select:2:1",
    inbound_message_id: 70,
    character_i: null,
    scene_mode: null,
  }));

  assert.equal(result.action, "ignore");
  assert.equal(result.reason, "navigation_stale_menu");
  assert.equal(result.navigation_revision, 12);
  assert.equal(calls.length, 0);
  assert.equal(navigationCalls.length, 1);
});

test("continues an accepted Telegram update without registering the same update twice", async () => {
  const { service, navigationCalls } = createService(buildAccessContext());

  const result = await service.evaluate(buildRequest({
    command: "/start",
    event_type: "command.received",
    route_target: "command",
    callback_data: null,
    callback_query_id: null,
    continuation_navigation_revision: 41,
  }));

  assert.equal(result.action, "show_character_gallery");
  assert.equal(result.navigation_revision, 41);
  assert.equal(result.navigation_status, "accepted");
  assert.deepEqual(navigationCalls, [{
    chatId: 101,
    updateId: 555,
    navigationRevision: 41,
  }]);
});

test("does not save language when a newer navigation revision wins first", async () => {
  const { service, languageCalls } = createService(
    buildAccessContext(),
    { languageUpdateStale: true },
  );

  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_query_id: "language-callback",
    callback_data: "language_select:en",
    character_i: null,
    scene_mode: null,
  }));

  assert.equal(result.action, "ignore");
  assert.equal(result.reason, "navigation_stale_before_language_update");
  assert.deepEqual(languageCalls[0], {
    sourceUserId: 202,
    language: "en",
    telegramChatId: 101,
    navigationRevision: 555,
  });
});

test("returns the started scene when selecting an existing character dialogue", async () => {
  const { service } = createService(buildAccessContext({
    chat_id: 202,
    telegram_chat_id: 101,
    character_i: 2,
    selected_character_i: 2,
    active_scene_session_id: "scene-character-2",
    active_scene_exists: true,
    scene_turn_no: 7,
  }));

  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "character_select:2:1",
    character_i: null,
    user_message: null,
  }));

  assert.equal(result.action, "show_character_mode_screen");
  assert.equal(result.chat_id, 202);
  assert.equal(result.active_scene_session_id, "scene-character-2");
  assert.equal(result.scene_turn_no, 7);
});

test("validates a bound reset callback without changing Telegram selection", async () => {
  const { service, calls } = createService(buildAccessContext({
    chat_id: 202,
    telegram_chat_id: 101,
    character_i: 2,
    selected_character_i: 2,
    active_scene_session_id: "scene-character-2",
    active_scene_exists: true,
    scene_turn_no: 7,
  }));

  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "newscene_confirm:yes:2:scene-character-2",
    character_i: null,
    user_message: null,
  }));

  assert.equal(result.action, "handle_newscene_confirm");
  assert.equal(result.character_i, 2);
  assert.equal(result.expected_scene_session_id, "scene-character-2");
  assert.equal(result.newscene_callback_valid, true);
  assert.equal(calls[0]?.requestedCharacterId, 2);
  assert.equal(calls[0]?.updateSelectedCharacter, false);
});

test("rejects reset callbacks after Telegram switched to another character", async () => {
  const { service, calls } = createService(buildAccessContext({
    chat_id: 202,
    telegram_chat_id: 101,
    character_i: 2,
    selected_character_i: 3,
    active_scene_session_id: "scene-character-2",
    active_scene_exists: true,
    scene_turn_no: 7,
  }));

  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "newscene_confirm:yes:2:scene-character-2",
    character_i: null,
    user_message: null,
  }));

  assert.equal(result.newscene_callback_valid, false);
  assert.equal(calls[0]?.updateSelectedCharacter, false);
});

test("rejects legacy unbound reset callbacks", async () => {
  const { service } = createService(buildAccessContext({
    active_scene_session_id: "scene-character-1",
    scene_turn_no: 1,
  }));

  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "newscene_confirm:yes",
    user_message: null,
  }));

  assert.equal(result.action, "handle_newscene_confirm");
  assert.equal(result.newscene_callback_valid, false);
});

const fingerprintSceneIds = [
  "scene-character-2",
  "fast_scene_skip:tg_crd_7c9e1b3d-5a6f-4b8d-8c0e-2f4a6b8d0e1c",
] as const;

for (const sceneSessionId of fingerprintSceneIds) {
  test(`binds the reset confirmation to scene ${sceneSessionId}`, async () => {
    const staleSceneId = sceneSessionId === fingerprintSceneIds[0]
      ? fingerprintSceneIds[1]
      : fingerprintSceneIds[0];
    const { service, calls } = createService(buildAccessContext({
      chat_id: 202,
      telegram_chat_id: 101,
      character_i: 2,
      selected_character_i: 2,
      active_scene_session_id: sceneSessionId,
      active_scene_exists: true,
      scene_turn_no: 7,
    }));

    const start = await service.evaluate(buildRequest({
      command: "/start",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
      character_i: null,
    }));
    assert.equal(start.action, "show_newscene_confirm");
    assert.equal(start.newscene_fingerprint, sceneFingerprint(sceneSessionId));

    const valid = await service.evaluate(buildRequest({
      event_type: "callback_query.received",
      callback_query_id: "fingerprint-callback",
      callback_data: `newscene_confirm:yes:2:h:${sceneFingerprint(sceneSessionId)}`,
      character_i: null,
      user_message: null,
    }));
    assert.equal(valid.action, "handle_newscene_confirm");
    assert.equal(valid.newscene_callback_valid, true);
    assert.equal(valid.expected_scene_session_id, sceneSessionId);
    assert.equal(calls[1]?.requestedCharacterId, 2);
    assert.equal(calls[1]?.updateSelectedCharacter, false);

    const stale = await service.evaluate(buildRequest({
      event_type: "callback_query.received",
      callback_query_id: "stale-fingerprint-callback",
      callback_data: `newscene_confirm:yes:2:h:${sceneFingerprint(staleSceneId)}`,
      character_i: null,
      user_message: null,
    }));
    assert.equal(stale.newscene_callback_valid, false);
    assert.equal(stale.expected_scene_session_id, null);
  });
}

test("routes valid structured callbacks by exact contract", async () => {
  const cases = [
    {
      callback_data: "reward_claim:2",
      intent: "reward_claim",
      action: "handle_reward_claim",
      reward_slot: 2,
    },
    {
      callback_data: "character_select:3",
      intent: "character_select",
      action: "show_character_mode_screen",
      character_i: 3,
      gallery_page: 1,
      uses_access: true,
    },
    {
      callback_data: "character_select:3:2",
      intent: "character_select",
      action: "show_character_mode_screen",
      character_i: 3,
      gallery_page: 2,
      uses_access: true,
    },
    {
      callback_data: "character_page:2",
      intent: "character_page",
      action: "show_character_gallery",
      gallery_page: 2,
    },
    {
      callback_data: "character_menu:back",
      intent: "character_back",
      action: "handle_character_back",
      gallery_page: 1,
    },
    {
      callback_data: "character_menu:back:2",
      intent: "character_back",
      action: "handle_character_back",
      gallery_page: 2,
    },
    {
      callback_data: "newscene_confirm:yes",
      intent: "newscene_confirm",
      action: "handle_newscene_confirm",
      uses_access: true,
    },
    {
      callback_data: "newscene_confirm:no",
      intent: "newscene_confirm",
      action: "handle_newscene_confirm",
      uses_access: true,
    },
    {
      callback_data: "terms_accept:start",
      intent: "terms_accept",
      action: "handle_terms_accept",
      uses_access: true,
    },
    {
      callback_data: "terms_accept:menu",
      intent: "terms_accept",
      action: "handle_terms_accept",
      uses_access: true,
    },
    {
      callback_data: "terms_accept:subscription",
      intent: "terms_accept",
      action: "handle_terms_accept",
      uses_access: true,
    },
    {
      callback_data: "terms_accept:paysupport",
      intent: "terms_accept",
      action: "handle_terms_accept",
      uses_access: true,
    },
  ] as const;

  for (const entry of cases) {
    const usesAccess = "uses_access" in entry && entry.uses_access === true;
    const { service, calls } = createService(
      buildAccessContext({
        character_i: "character_i" in entry ? entry.character_i : 1,
      }),
      { throwOnCall: !usesAccess },
    );
    const result = await service.evaluate(
      buildRequest({
        event_type: "callback_query.received",
        callback_data: entry.callback_data,
        character_i: null,
        user_message: null,
      }),
    );

    assert.equal(result.intent, entry.intent);
    assert.equal(result.action, entry.action);
    assert.equal(result.allowed, true);
    if ("reward_slot" in entry) assert.equal(result.reward_slot, entry.reward_slot);
    if ("character_i" in entry) assert.equal(result.character_i, entry.character_i);
    if ("gallery_page" in entry) assert.equal(result.gallery_page, entry.gallery_page);
    assert.equal(calls.length, usesAccess ? 1 : 0);
  }
});

test("structured callback payload fields are returned for n8n contracts", async () => {
  const cases = [
    {
      callback_data: "newscene_confirm:yes",
      field: "newscene_action",
      value: "yes",
    },
    {
      callback_data: "newscene_confirm:no",
      field: "newscene_action",
      value: "no",
    },
    {
      callback_data: "terms_accept:menu",
      field: "post_accept_intent",
      value: "menu",
    },
    {
      callback_data: "terms_accept:paysupport",
      field: "post_accept_intent",
      value: "paysupport",
    },
  ] as const;

  for (const entry of cases) {
    const usesAccess = entry.callback_data.startsWith("newscene_confirm:")
      || entry.callback_data.startsWith("terms_accept:");
    const { service, calls } = createService(buildAccessContext(), {
      throwOnCall: !usesAccess,
    });
    const result = await service.evaluate(
      buildRequest({
        event_type: "callback_query.received",
        callback_data: entry.callback_data,
        user_message: null,
      }),
    );

    assert.equal(result[entry.field], entry.value);
    assert.equal(calls.length, usesAccess ? 1 : 0);
  }
});

test("returns handle_character_back without repository call", async () => {
  const { service, calls } = createService(buildAccessContext(), {
    throwOnCall: true,
  });

  const result = await service.evaluate(
    buildRequest({
      event_type: "callback_query.received",
      callback_data: "character_menu:back",
      user_message: null,
    }),
  );

  assert.equal(result.intent, "character_back");
  assert.equal(result.action, "handle_character_back");
  assert.equal(result.gallery_page, 1);
  assert.equal(result.allowed, true);
  assert.equal(calls.length, 0);
});

test("scene message is classified by event_type without route_target", async () => {
  const { service, calls } = createService(buildAccessContext({ turns_today: 2 }));

  const result = await service.evaluate(
    buildRequest({
      route_target: null,
      event_type: "message.caption.received",
    }),
  );

  assert.equal(result.action, "run_scene_core");
  assert.equal(result.decision, "allow_scene");
  assert.equal(result.allowed, true);
  assert.equal(calls.length, 1);
});

test("paysupport appends both free credit lines from ux copy", async () => {
  const { service } = createService(
    buildAccessContext({
      free_fast_scene_skips: 2,
      free_scene_unlocks: 1,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/paysupport",
      event_type: "command.received",
      message_type: "command",
    }),
  );

  assert.equal(result.action, "send_paysupport_message");
  assert.equal(result.text, "text\nfast skips: 2\nscene unlocks: 1");
  assert.equal(result.parse_mode, "HTML");
});

test("paysupport omits zero free credit lines", async () => {
  const { service } = createService(
    buildAccessContext({
      free_fast_scene_skips: 3,
      free_scene_unlocks: 0,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/paysupport",
      event_type: "command.received",
      message_type: "command",
    }),
  );

  assert.equal(result.text, "text\nfast skips: 3");
});

test("paysupport shows base message only when free credits are zero", async () => {
  const { service } = createService();

  const result = await service.evaluate(
    buildRequest({
      command: "/paysupport",
      event_type: "command.received",
      message_type: "command",
    }),
  );

  assert.equal(result.text, "text");
});

test("paysupport shows free credits even with active subscription", async () => {
  const { service } = createService(
    buildAccessContext({
      subscription_active: true,
      subscription_sku: "payment_plan_2",
      subscription_until: "2026-09-30T10:00:00.000Z",
      free_fast_scene_skips: 1,
      free_scene_unlocks: 1,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      command: "/paysupport",
      event_type: "command.received",
      message_type: "command",
    }),
  );

  assert.equal(result.action, "send_paysupport_message");
  assert.equal(result.text, "text\nfast skips: 1\nscene unlocks: 1");
});

test("scene mode callback is not blocked by daily limit", async () => {
  const { service, calls } = createService(buildAccessContext({ turns_today: 20 }));

  const result = await service.evaluate(
    buildRequest({
      event_type: "callback_query.received",
      callback_data: "scene_mode:fast",
      user_message: null,
    }),
  );

  assert.equal(result.intent, "scene_mode");
  assert.equal(result.action, "handle_scene_mode");
  assert.equal(result.scene_mode, "fast");
  assert.equal(result.decision, "noop");
  assert.equal(result.allowed, true);
  assert.equal(result.reason, "scene_mode");
  assert.equal(calls.length, 1);
});

test("scene mode callback accepts mode with character id", async () => {
  const { service, calls } = createService(buildAccessContext({ turns_today: 20 }));

  const result = await service.evaluate(
    buildRequest({
      event_type: "callback_query.received",
      callback_data: "scene_mode:fast:2",
      character_i: null,
      scene_mode: null,
      user_message: null,
    }),
  );

  assert.equal(result.intent, "scene_mode");
  assert.equal(result.action, "handle_scene_mode");
  assert.equal(result.scene_mode, "fast");
  assert.equal(result.character_i, 2);
  assert.equal(result.allowed, true);
  assert.equal(calls.length, 1);
});

test("scene mode callback keeps two-part compatibility", async () => {
  const { service, calls } = createService(buildAccessContext());

  const result = await service.evaluate(
    buildRequest({
      event_type: "callback_query.received",
      callback_data: "scene_mode:roleplay",
      scene_mode: null,
      user_message: null,
    }),
  );

  assert.equal(result.intent, "scene_mode");
  assert.equal(result.action, "handle_scene_mode");
  assert.equal(result.scene_mode, "roleplay");
  assert.equal(result.allowed, true);
  assert.equal(calls.length, 1);
});

test("marks an existing scene started before its first user turn", async () => {
  const { service } = createService(buildAccessContext({
    active_scene_session_id: "freshly-started-scene",
    active_scene_exists: true,
    scene_turn_no: -1,
  }));

  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "scene_mode:roleplay:1",
    scene_mode: null,
    user_message: null,
  }));

  assert.equal(result.action, "handle_scene_mode");
  assert.equal(result.has_started_scene, true);
  assert.equal(result.scene_turn_no, null);
});

test("malformed known structured callbacks are ignored before commerce fallback", async () => {
  const callbacks = [
    "scene_mode:banana",
    "scene_mode:fast:abc",
    "scene_mode:fast:2:extra",
    "character_select:abc",
    "character_select:2:extra",
    "character_select:2:3:extra",
    "character_page:0",
    "character_page:abc",
    "character_menu:back:0",
    "character_menu:back:2:extra",
    "newscene_confirm:maybe",
    "terms_accept:whatever",
    "reward_claim:1:extra",
  ];

  for (const callbackData of callbacks) {
    const { service, calls } = createService(buildAccessContext(), {
      throwOnCall: true,
    });
    const result = await service.evaluate(
      buildRequest({
        event_type: "callback_query.received",
        callback_data: callbackData,
        character_i: null,
        scene_mode: null,
        user_message: null,
      }),
    );

    assert.equal(result.intent, "interaction_event");
    assert.equal(result.action, "ignore");
    assert.equal(result.decision, "noop");
    assert.equal(result.allowed, true);
    assert.equal(calls.length, 0);
  }
});

test("payment is classified by event_type without route_target", async () => {
  const { service, calls } = createService(buildAccessContext(), {
    throwOnCall: true,
  });

  const result = await service.evaluate(
    buildRequest({
      route_target: null,
      event_type: "payment.success.received",
      user_message: null,
    }),
  );

  assert.equal(result.action, "handle_commerce_interaction");
  assert.equal(result.decision, "noop");
  assert.equal(result.allowed, true);
  assert.equal(calls.length, 0);
});

test("commerce callback preserves panel text and entities passthrough", async () => {
  const { service, calls } = createService(buildAccessContext(), {
    throwOnCall: true,
  });

  const entities = [{ type: "bold", offset: 0, length: 4 }];
  const rawUpdate = { callback_query: { id: "cbq-1" } };
  const result = await service.evaluate(
    buildRequest({
      route_target: null,
      event_type: "callback_query.received",
      callback_data: "btn_token",
      panel_text: "text",
      panel_entities_json: entities,
      raw_update: rawUpdate,
      user_message: null,
    }),
  );

  assert.equal(result.action, "handle_commerce_interaction");
  assert.equal(result.decision, "noop");
  assert.equal(result.panel_text, "text");
  assert.deepEqual(result.panel_entities_json, entities);
  assert.deepEqual(result.raw_update, rawUpdate);
  assert.equal(calls.length, 0);
});

test("reward callback is routed before generic commerce without access lookup", async () => {
  const { service, calls } = createService(buildAccessContext(), {
    throwOnCall: true,
  });

  const result = await service.evaluate(
    buildRequest({
      event_type: "callback_query.received",
      callback_data: "reward_claim:2",
      callback_query_id: "reward-callback",
      user_message: null,
    }),
  );

  assert.equal(result.intent, "reward_claim");
  assert.equal(result.action, "handle_reward_claim");
  assert.equal(result.reward_slot, 2);
  assert.equal(result.allowed, true);
  assert.equal(calls.length, 0);
});

test("invalid reward callback does not fall through to commerce", async () => {
  const { service, calls } = createService(buildAccessContext(), {
    throwOnCall: true,
  });
  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "reward_claim:not-a-slot",
    user_message: null,
  }));

  assert.equal(result.action, "ignore");
  assert.equal(result.intent, "interaction_event");
  assert.equal(calls.length, 0);
});

test("reward callback rejects trailing callback payload fields", async () => {
  const { service } = createService(buildAccessContext(), { throwOnCall: true });
  const result = await service.evaluate(buildRequest({
    event_type: "callback_query.received",
    callback_data: "reward_claim:1:unexpected",
    user_message: null,
  }));
  assert.equal(result.action, "ignore");
});

test("reachability is classified by event_type without route_target", async () => {
  const { service, calls } = createService(buildAccessContext(), {
    throwOnCall: true,
  });

  const result = await service.evaluate(
    buildRequest({
      route_target: null,
      event_type: "my_chat_member.updated",
      reachability_status: "blocked",
      telegram_chat_status: "kicked",
      user_message: null,
    }),
  );

  assert.equal(result.action, "update_reachability_state");
  assert.equal(result.decision, "noop");
  assert.equal(result.allowed, true);
  assert.equal(calls.length, 0);
});

test("non-gated bypass events do not call repository", async () => {
  const cases: AccessDecisionRequest[] = [
    buildRequest({
      callback_data: "character_menu:back",
      event_type: "callback_query.received",
      user_message: null,
    }),
    buildRequest({
      event_type: "callback_query.received",
      user_message: null,
    }),
    buildRequest({
      event_type: "payment.pre_checkout.received",
      user_message: null,
    }),
    buildRequest({
      command: "/unknown",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
    buildRequest({
      event_type: null,
      user_message: null,
    }),
  ];

  for (const request of cases) {
    const { service, calls } = createService(buildAccessContext(), {
      throwOnCall: true,
    });
    const result = await service.evaluate(request);
    assert.equal(calls.length, 0);
    assert.equal(result.decision, "noop");
  }
});

test("access-controlled intents call repository exactly once", async () => {
  const requests: AccessDecisionRequest[] = [
    buildRequest({
      command: "/start",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
    buildRequest({
      command: "/menu",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
    buildRequest({
      command: "/subscription",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
    buildRequest({
      command: "/paysupport",
      event_type: "command.received",
      message_type: "command",
      user_message: null,
    }),
    buildRequest({
      callback_data: "scene_mode:roleplay",
      event_type: "callback_query.received",
      user_message: null,
    }),
    buildRequest({
      callback_data: "newscene_confirm:yes",
      event_type: "callback_query.received",
      user_message: null,
    }),
    buildRequest({
      callback_data: "character_select:3",
      event_type: "callback_query.received",
      user_message: null,
    }),
    buildRequest({
      event_type: "message.text.received",
      route_target: null,
    }),
  ];

  for (const request of requests) {
    const { service, calls } = createService(buildAccessContext({ turns_today: 1 }));
    await service.evaluate(request);
    assert.equal(calls.length, 1);
  }
});

test("preserves additional normalized fields in the response", async () => {
  const { service } = createService(
    buildAccessContext({
      turns_today: 2,
      active_menu_screen: "character_detail",
      active_menu_message_id: 451,
    }),
  );

  const result = await service.evaluate(
    buildRequest({
      callback_data: "scene_mode:fast",
      callback_query_id: "cbq_1",
      pre_checkout_query_id: "pcq_1",
      invoice_payload: "inv_555",
      telegram_payment_charge_id: "tg_charge_1",
      provider_payment_charge_id: "provider_charge_1",
      payment_currency: "XTR",
      payment_total_amount: 200,
      reachability_status: "reachable",
      telegram_chat_status: "member",
      user_message: null,
    }),
  );

  assert.equal(result.source, "telegram");
  assert.equal(result.callback_data, "scene_mode:fast");
  assert.equal(result.callback_query_id, "cbq_1");
  assert.equal(result.pre_checkout_query_id, "pcq_1");
  assert.equal(result.invoice_payload, "inv_555");
  assert.equal(result.telegram_payment_charge_id, "tg_charge_1");
  assert.equal(result.provider_payment_charge_id, "provider_charge_1");
  assert.equal(result.payment_currency, "XTR");
  assert.equal(result.payment_total_amount, 200);
  assert.equal(result.reachability_status, "reachable");
  assert.equal(result.telegram_chat_status, "member");
  assert.equal(result.scene_mode, "fast");
  assert.equal(result.active_menu_screen, "character_detail");
  assert.equal(result.active_menu_message_id, 451);
});

test("returns stable idempotency_key for same update", async () => {
  const { service } = createService(buildAccessContext({ turns_today: 1 }));
  const request = buildRequest({ update_id: 777, source: "telegram" });

  const first = await service.evaluate(request);
  const second = await service.evaluate(request);

  assert.equal(first.idempotency_key, "telegram:777");
  assert.equal(second.idempotency_key, "telegram:777");
  assert.equal(first.idempotency_key, second.idempotency_key);
});

test("subscription offer retry preserves its own active panel", async () => {
  const { service, dismissCalls } = createService(buildAccessContext());

  const result = await service.evaluate(
    buildRequest({
      command: "/subscription",
      event_type: "command.received",
      message_type: "command",
      update_id: 777,
      user_message: "/subscription",
    }),
  );

  assert.equal(result.action, "show_subscription_offer");
  assert.equal(result.dismiss_subscription_offer_message_id, undefined);
  assert.deepEqual(dismissCalls, [
    { chatId: 101, currentOfferId: "telegram:777" },
  ]);
});

test("new ordinary user action dismisses the previous subscription offer panel", async () => {
  const { service, dismissCalls } = createService(buildAccessContext(), {
    dismissMessageId: 888,
  });

  const result = await service.evaluate(
    buildRequest({
      event_type: "message.text.received",
      message_type: "text",
      user_message: "next message",
      update_id: 778,
    }),
  );

  assert.equal(result.action, "run_scene_core");
  assert.equal(result.dismiss_subscription_offer_message_id, 888);
  assert.deepEqual(dismissCalls, [
    { chatId: 101, currentOfferId: null },
  ]);
});

test("payment and opaque commerce events do not dismiss subscription offer panels", async () => {
  const requests = [
    buildRequest({
      event_type: "payment.pre_checkout.received",
      message_type: null,
      route_target: null,
      callback_data: null,
      user_message: null,
      command: null,
    }),
    buildRequest({
      event_type: "callback_query.received",
      message_type: null,
      route_target: null,
      callback_data: "btn_abcdef0123456789abcdef0123456789",
      user_message: null,
      command: null,
    }),
  ];

  for (const request of requests) {
    const { service, dismissCalls } = createService(buildAccessContext(), {
      dismissMessageId: 888,
    });

    const result = await service.evaluate(request);

    assert.equal(result.action, "handle_commerce_interaction");
    assert.deepEqual(dismissCalls, []);
  }
});

test("language selector and language change keep existing payment offers valid", async () => {
  const requests = [
    buildRequest({
      command: "/language",
      event_type: "command.received",
      message_type: "command",
      user_message: "/language",
    }),
    buildRequest({
      command: null,
      event_type: "callback_query.received",
      message_type: null,
      user_message: null,
      callback_data: "language_select:en",
      callback_query_id: "language-callback",
    }),
  ];

  for (const request of requests) {
    const { service, dismissCalls } = createService(buildAccessContext(), {
      dismissMessageId: 888,
    });
    await service.evaluate(request);
    assert.deepEqual(dismissCalls, []);
  }
});

test("uses special post_accept_intent for gated subscription, paysupport, and menu commands", async () => {
  const { service } = createService(
    buildAccessContext({
      language: "ru",
      language_confirmed_at: "2026-10-29T00:00:00.000Z",
      terms_accepted_at: null,
    }),
  );

  const subscriptionResult = await service.evaluate(
    buildRequest({
      command: "/subscription",
      event_type: "command.received",
      message_type: "command",
    }),
  );
  assert.equal(subscriptionResult.post_accept_intent, "subscription");

  const paysupportResult = await service.evaluate(
    buildRequest({
      command: "/paysupport",
      event_type: "command.received",
      message_type: "command",
    }),
  );
  assert.equal(paysupportResult.post_accept_intent, "paysupport");

  const menuResult = await service.evaluate(
    buildRequest({
      command: "/menu",
      event_type: "command.received",
      message_type: "command",
    }),
  );
  assert.equal(menuResult.post_accept_intent, "menu");
});
