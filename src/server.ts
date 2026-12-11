import "dotenv/config";
import { registerWebCommerceRoutes } from './web/commerceRoutes.js';
import { createWebCommerce } from './web/commerceFactory.js';
import type { WebCommerceService } from './web/commerce.js';
import { registerWebEngineRoutes, WebEngineBridge } from './web/engineBridge.js';
import Fastify from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "./config.js";
import { sql } from "./db.js";
import { safeErrorCode, safeLogSerializers } from './safeLogging.js';
import { ChatAccessRepository } from "./application/chatAccessRepository.js";
import { AccessDecisionService } from "./application/telegramRouterDecision.js";
import { MediaCommerceRepository } from "./application/mediaCommerceRepository.js";
import {dispatchTelegramCreditRecovery, startCommerceRecovery} from './modules/commerce/recovery.js';
import {
  MediaCommerceDecisionService,
  MediaCommerceOperationError,
} from "./application/mediaCommerceDecision.js";
import { mediaCommerceRequestSchema } from "./mediaCommerce/requestSchema.js";
import { isInternalApiAuthorized } from "./internalApiAuth.js";
import { runWithRequestContext } from "./requestContext.js";
import { LocalizationService } from "./localization.js";
import { LocalizationRepository } from "./localizationRepository.js";
import { RewardRepository } from "./modules/access/rewardRepository.js";
import { RewardService, RewardUnavailableError } from "./modules/access/rewardService.js";
import { SupabaseAuthVerifier } from "./web/auth.js";
import { registerWebRoutes, type WebRoutesOptions } from "./web/routes.js";
import { WebRepository } from "./modules/chats/webRepository.js";
import { createWebDeliveryTransport, WebDeliveryWorker } from "./web/delivery.js";
import { registerWebCors } from './web/cors.js';
import { registerWebFeatures } from './web/features.js';
import { WebFeaturesRepository } from './web/featuresRepository.js';
import type { WebFeaturesRepositoryContract } from './web/featuresTypes.js';
import { TelegramLoginVerifier, type TelegramProofVerifier } from './web/telegramLink.js';
import {
  nonNegativeIntegerInputSchema,
  positiveIntegerInputSchema,
} from "./numericSchemas.js";
import {
  TelegramBotClient,
  type TelegramNavigationTransport,
} from "./telegramBotClient.js";
import { TelegramNavigationRepository } from "./telegramNavigationRepository.js";
import {
  TelegramNavigationRenderer,
  type TelegramNavigationRenderInput,
} from "./telegramNavigationRenderer.js";

const routerRequestSchema = z.object({
  chat_id: positiveIntegerInputSchema,
  source: z.string().trim().nullable().optional(),
  update_id: positiveIntegerInputSchema.nullable().optional(),
  continuation_navigation_revision: positiveIntegerInputSchema.nullable().optional(),
  source_user_id: positiveIntegerInputSchema.nullable().optional(),
  command: z.string().trim().nullable().optional(),
  event_type: z.string().trim().nullable().optional(),
  route_target: z.string().trim().nullable().optional(),
  message_type: z.string().trim().nullable().optional(),
  user_message: z.string().nullable().optional(),
  raw_update: z.unknown().nullable().optional(),
  inbound_message_id: positiveIntegerInputSchema.nullable().optional(),
  character_i: positiveIntegerInputSchema.nullable().optional(),
  scene_mode: z.string().trim().nullable().optional(),
  callback_data: z.string().trim().nullable().optional(),
  callback_query_id: z.string().trim().nullable().optional(),
  panel_text: z.string().nullable().optional(),
  panel_entities_json: z.unknown().nullable().optional(),
  pre_checkout_query_id: z.string().trim().nullable().optional(),
  invoice_payload: z.string().trim().nullable().optional(),
  telegram_payment_charge_id: z.string().trim().nullable().optional(),
  provider_payment_charge_id: z.string().trim().nullable().optional(),
  payment_currency: z.string().trim().nullable().optional(),
  payment_total_amount: nonNegativeIntegerInputSchema.nullable().optional(),
  reachability_status: z.string().trim().nullable().optional(),
  telegram_chat_status: z.string().trim().nullable().optional(),
});

const telegramNavigationRenderSchema = z.object({
  telegram_chat_id: positiveIntegerInputSchema,
  navigation_revision: positiveIntegerInputSchema,
  screen: z.enum(["character_gallery", "character_mode"]),
  text: z.string().min(1),
  reply_markup: z.record(z.string(), z.unknown()),
  parse_mode: z.literal("HTML").optional(),
  disable_web_page_preview: z.boolean().optional(),
  gallery_media: z.array(z.object({
    type: z.literal("photo"),
    media: z.string().trim().min(1),
  }).strict()).max(10).optional(),
  menu_photo_url: z.string().trim().min(1).nullable().optional(),
  selected_character_i: positiveIntegerInputSchema.nullable().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.screen === "character_mode" && value.selected_character_i == null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["selected_character_i"],
      message: "character_mode requires selected_character_i",
    });
  }
});

type RouterDecisionEvaluator = Pick<AccessDecisionService, "evaluate">;
type TelegramAccountLinker = Pick<ChatAccessRepository, "ensureTelegramAccountLink">
  & Partial<Pick<ChatAccessRepository, "resolveTelegramLanguage">>;
type TelegramDeliveryResolver = Pick<ChatAccessRepository, "resolveTelegramChatId">;
type MediaCommerceDecisionEvaluator = Pick<MediaCommerceDecisionService, "evaluate">;
type SbpCheckoutResolver = Pick<MediaCommerceDecisionService, "resolveSbpCheckout">;
type NavigationRenderer = Pick<TelegramNavigationRenderer, "render">;
type RewardClaimer = Pick<
  RewardService,
  "claimReward" | "claimConfiguredSlot" | "assignConfiguredSlot" | "bindGrantMessage"
>;

type BuildAppOptions = {
  accessDecisionService?: RouterDecisionEvaluator;
  telegramAccountLinker?: TelegramAccountLinker;
  telegramDeliveryResolver?: TelegramDeliveryResolver;
  mediaCommerceDecisionService?: MediaCommerceDecisionEvaluator;
  sbpCheckoutService?: SbpCheckoutResolver;
  rewardService?: RewardClaimer;
  localizationService?: LocalizationService;
  telegramTransport?: TelegramNavigationTransport;
  telegramNavigationRenderer?: NavigationRenderer;
  web?: Omit<WebRoutesOptions, "localization"> & { localization?: LocalizationService; deliveryWorker?: Pick<WebDeliveryWorker, "start" | "stop">; commerce?: WebCommerceService; features?: WebFeaturesRepositoryContract; telegramVerifier?: TelegramProofVerifier };
  logger?: boolean;
};

function extractPostgresCode(error: unknown): string | null {
  if (
    typeof error === "object"
    && error != null
    && "code" in error
    && typeof error.code === "string"
    && error.code.trim().length > 0
  ) {
    return error.code.trim();
  }

  return null;
}

function isCharacterNavigationCallback(callbackData: string | null | undefined): boolean {
  const value = callbackData?.trim() ?? "";
  return value.startsWith("character_select:")
    || value.startsWith("character_page:")
    || value.startsWith("character_menu:")
    || value.startsWith("scene_mode:");
}

export function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    logger: options.logger === false ? false : { serializers: safeLogSerializers },
  });
  app.setErrorHandler((error, request, reply) => {
    const candidate = error && typeof error === 'object' && 'statusCode' in error ? Number(error.statusCode) : 500;
    const status = Number.isInteger(candidate) && candidate >= 400 && candidate < 500 ? candidate : 500;
    request.log.error({ request_id: request.id, code: safeErrorCode(error) }, 'HTTP request failed');
    return reply.status(status).send({ statusCode: status, error: status < 500 ? 'Bad Request' : 'Internal Server Error',
      message: status < 500 ? 'Invalid request' : 'Request failed', request_id: request.id });
  });

  const localizationService = options.localizationService
    ?? new LocalizationService(
      new LocalizationRepository(),
      {
        characterGalleryOrder: config.TELEGRAM_CHARACTER_GALLERY_ORDER_JSON,
        characterVoteUrl: config.TELEGRAM_CHARACTER_VOTE_URL,
        webPublicOrigin: config.WEB_PUBLIC_ORIGIN,
      },
    );

  const defaultChatAccessRepository = new ChatAccessRepository();
  const telegramTransport = options.telegramTransport ?? new TelegramBotClient();
  const telegramNavigationRenderer = options.telegramNavigationRenderer
    ?? new TelegramNavigationRenderer(
      new TelegramNavigationRepository(),
      telegramTransport,
    );
  const accessDecisionService = options.accessDecisionService
    ?? new AccessDecisionService(defaultChatAccessRepository, localizationService);
  const telegramAccountLinker = options.telegramAccountLinker
    ?? defaultChatAccessRepository;
  const telegramDeliveryResolver = options.telegramDeliveryResolver
    ?? defaultChatAccessRepository;
  const defaultMediaCommerceService =
    options.mediaCommerceDecisionService == null || options.sbpCheckoutService == null
      ? new MediaCommerceDecisionService(
        new MediaCommerceRepository(),
        undefined,
        undefined,
        undefined,
        undefined,
        localizationService,
      )
      : null;
  const mediaCommerceDecisionService = options.mediaCommerceDecisionService
    ?? defaultMediaCommerceService!;
  const sbpCheckoutService = options.sbpCheckoutService
    ?? defaultMediaCommerceService!;
  const rewardService = options.rewardService
    ?? new RewardService(new RewardRepository(), config.REWARD_SLOTS_JSON);

  app.get("/healthz", async () => ({ ok: true }));

  app.addHook("onRequest", async (request, reply) => {
    const isPublicSbpRedirect =
      request.method === "GET"
      && /^\/v1\/pay\/sbp\/[^/?]+(?:\?.*)?$/u.test(request.raw.url ?? "");
    if (
      !request.raw.url?.startsWith("/v1/")
      || isPublicSbpRedirect
    ) {
      return;
    }

    if (
      !isInternalApiAuthorized(
        request.headers,
        config.INTERNAL_API_KEY_HEADER,
        config.INTERNAL_API_KEY,
      )
    ) {
      return reply.status(401).send({ error: "unauthorized" });
    }
  });

  const handleRouterDecision = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const parsed = routerRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "invalid_request",
        issues: parsed.error.issues,
      });
    }

    const callbackAcknowledgement = parsed.data.callback_query_id
      && isCharacterNavigationCallback(parsed.data.callback_data)
      ? telegramTransport.answerCallbackQuery(parsed.data.callback_query_id).catch((error) => {
        request.log.warn(
          { request_id: request.id, code: safeErrorCode(error) },
          "Telegram callback acknowledgement failed",
        );
      })
      : Promise.resolve();
    const result = await accessDecisionService.evaluate(parsed.data, request.log);
    await callbackAcknowledgement;
    return reply.send(result);
  };

  const handleTelegramNavigationRender = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const parsed = telegramNavigationRenderSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "invalid_request",
        issues: parsed.error.issues,
      });
    }
    const result = await telegramNavigationRenderer.render(
      parsed.data as TelegramNavigationRenderInput,
    );
    if (result.status === "failed") return reply.status(502).send(result);
    if (result.status === "uncertain") return reply.status(504).send(result);
    return reply.send(result);
  };

  const handleMediaCommerceDecision = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const parsed = mediaCommerceRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "invalid_request",
        issues: parsed.error.issues,
      });
    }

    try {
      const telegramChatId = parsed.data.telegram_chat_id ?? parsed.data.chat_id;
      if (telegramChatId != null && parsed.data.source_user_id != null) {
        await telegramAccountLinker.ensureTelegramAccountLink(
          telegramChatId,
          parsed.data.source_user_id,
        );
      }

      const result = await runWithRequestContext(
        { requestId: request.id },
        () => mediaCommerceDecisionService.evaluate(parsed.data, request.log),
      );
      const resolvedTelegramChatId = result.telegram_chat_id
        ?? parsed.data.telegram_chat_id
        ?? (result.chat_id == null
          || parsed.data.event_type !== "payment.confirmed.received"
          ? null
          : await telegramDeliveryResolver.resolveTelegramChatId(result.chat_id));
      return reply.send({
        ...result,
        telegram_chat_id: resolvedTelegramChatId,
      });
    } catch (error) {
      const operation = error instanceof MediaCommerceOperationError
        ? error.operation
        : "unknown";
      const code = error instanceof MediaCommerceOperationError
        ? error.code
        : extractPostgresCode(error);

      request.log.error(
        {
          request_id: request.id,
          operation,
          code,
        },
        "MediaCommerce operation failed",
      );

      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: "MediaCommerce operation failed",
        request_id: request.id,
        operation,
        code,
      });
    }
  };

  app.post("/v1/router-decision", handleRouterDecision);
  app.post("/v1/telegram/navigation/render", handleTelegramNavigationRender);
  app.post("/v1/media-commerce-decision", handleMediaCommerceDecision);
  app.get("/v1/pay/sbp/:token", async (request, reply) => {
    const parsed = z.object({
      token: z.string().trim().min(1),
    }).safeParse(request.params);
    if (!parsed.success) {
      return reply.status(404).send({ error: "payment_not_found" });
    }

    try {
      const checkoutUrl = await runWithRequestContext(
        { requestId: request.id },
        () => sbpCheckoutService.resolveSbpCheckout(parsed.data.token),
      );
      return reply.redirect(checkoutUrl, 302);
    } catch (error) {
      if (!(error instanceof MediaCommerceOperationError)) throw error;

      if (error.code === "sbp_invoice_not_found") {
        return reply.status(404).send({ error: "payment_not_found" });
      }
      if (error.code === "maintenance_mode") {
        return reply.status(503).send({ error: "maintenance" });
      }
      if ([
        "sbp_invoice_kind_invalid",
        "sbp_invoice_not_payable",
        "sbp_payment_source_invalid",
        "sbp_invoice_status_invalid",
        "sbp_invoice_action_invalid",
        "sbp_invoice_expired",
        "sbp_provider_status_pending",
        "sbp_provider_status_confirmed",
        "sbp_provider_status_chargebacked",
        "sbp_successor_context_stale",
        "sbp_retry_chain_corrupt",
      ].includes(error.code ?? "")) {
        return reply.status(410).send({ error: "payment_unavailable" });
      }
      if (error.code === "sbp_checkout_creation_in_progress") {
        return reply.status(409).send({ error: "payment_creation_in_progress" });
      }
      if (error.code === "sbp_checkout_creation_uncertain") {
        return reply.status(503).send({ error: "payment_reconciliation_required" });
      }
      if (error.code === "sbp_provider_status_ambiguous") {
        return reply.status(503).send({ error: "payment_reconciliation_required" });
      }
      throw error;
    }
  });
  app.post("/v1/rewards/claim-slot", async (request, reply) => {
    const parsed = z.object({
      chat_id: positiveIntegerInputSchema,
      reward_slot: positiveIntegerInputSchema,
      callback_query_id: z.string().trim().nullable().optional(),
      source_user_id: positiveIntegerInputSchema.nullable().optional(),
      inbound_message_id: positiveIntegerInputSchema.nullable().optional(),
      raw_update: z.unknown().nullable().optional(),
    }).safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "invalid_request",
        issues: parsed.error.issues,
      });
    }

    let rewardCopy = (await localizationService.getTelegramCopy("ru")).rewards;
    try {
      if (parsed.data.source_user_id != null) {
        await telegramAccountLinker.ensureTelegramAccountLink(
          parsed.data.chat_id,
          parsed.data.source_user_id,
        );
        const language = telegramAccountLinker.resolveTelegramLanguage
          ? await telegramAccountLinker.resolveTelegramLanguage(parsed.data.source_user_id)
          : null;
        rewardCopy = (await localizationService.getTelegramCopy(language)).rewards;
      }

      const result = await rewardService.claimConfiguredSlot({
        chatId: parsed.data.chat_id,
        slot: parsed.data.reward_slot,
        telegramMessageId: parsed.data.inbound_message_id ?? null,
        copy: rewardCopy,
      });
      return reply.send({
        ...parsed.data,
        ...result,
      });
    } catch (error) {
      if (error instanceof RewardUnavailableError) {
        return reply.send({
          status: "unavailable",
          callback_answer_text: rewardCopy?.unavailable ?? "",
          next_action: null,
          reward_slot: parsed.data.reward_slot,
          chat_id: parsed.data.chat_id,
          callback_query_id: parsed.data.callback_query_id ?? null,
          source_user_id: parsed.data.source_user_id ?? null,
          inbound_message_id: parsed.data.inbound_message_id ?? null,
          raw_update: parsed.data.raw_update ?? null,
        });
      }
      throw error;
    }
  });
  app.post("/v1/rewards/claim", async (request, reply) => {
    const parsed = z.object({
      chat_id: positiveIntegerInputSchema,
      campaign_id: z.string().trim().min(1),
    }).safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "invalid_request",
        issues: parsed.error.issues,
      });
    }

    try {
      return reply.send(await rewardService.claimReward({
        chatId: parsed.data.chat_id,
        campaignId: parsed.data.campaign_id,
      }));
    } catch (error) {
      if (error instanceof RewardUnavailableError) {
        return reply.send({
          status: "unavailable",
          campaign_id: parsed.data.campaign_id,
        });
      }
      throw error;
    }
  });
  app.post("/v1/rewards/grants", async (request, reply) => {
    const parsed = z.object({
      chat_id: positiveIntegerInputSchema,
      reward_slot: positiveIntegerInputSchema,
    }).safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "invalid_request",
        issues: parsed.error.issues,
      });
    }

    try {
      return reply.send(await rewardService.assignConfiguredSlot({
        chatId: parsed.data.chat_id,
        slot: parsed.data.reward_slot,
      }));
    } catch (error) {
      if (error instanceof RewardUnavailableError) {
        return reply.status(409).send({
          chat_id: parsed.data.chat_id,
          slot: parsed.data.reward_slot,
          status: "unavailable",
        });
      }
      throw error;
    }
  });
  app.post("/v1/rewards/grants/:grantId/bind-message", async (request, reply) => {
    const params = z.object({
      grantId: positiveIntegerInputSchema,
    }).safeParse(request.params);
    const body = z.object({
      telegram_message_id: positiveIntegerInputSchema,
    }).safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.status(400).send({
        error: "invalid_request",
        issues: [
          ...(params.success ? [] : params.error.issues),
          ...(body.success ? [] : body.error.issues),
        ],
      });
    }

    try {
      return reply.send(await rewardService.bindGrantMessage({
        grantId: params.data.grantId,
        telegramMessageId: body.data.telegram_message_id,
      }));
    } catch (error) {
      if (error instanceof RewardUnavailableError) {
        return reply.status(404).send({
          grant_id: params.data.grantId,
          status: "not_found",
        });
      }
      throw error;
    }
  });

  let web = options.web;
  if (!web && config.WEB_ENABLED) {
    const repository = new WebRepository();
    const transport = createWebDeliveryTransport({
      url: config.WEB_N8N_WEBHOOK_URL!,
      secret: config.WEB_N8N_WEBHOOK_SECRET!,
      timeoutMs: config.WEB_DELIVERY_TIMEOUT_MS,
    });
    const worker = new WebDeliveryWorker({
      store: repository,
      transport,
      maxAttempts: config.WEB_DELIVERY_MAX_ATTEMPTS,
      leaseMs: Math.max(30_000, config.WEB_DELIVERY_TIMEOUT_MS + 15_000),
      pollMs: config.WEB_DELIVERY_POLL_MS,
      onError: (code) => app.log.error({ code }, "Web delivery temporarily unavailable"),
    });
    web = {
      repository,
      authenticator: new SupabaseAuthVerifier(config.SUPABASE_URL!, config.SUPABASE_PUBLISHABLE_KEY!, fetch, 10_000, config.SUPABASE_TELEGRAM_PROVIDER),
      localization: localizationService,
      deliveryWorker: worker,
      commerce: createWebCommerce(repository, localizationService),
      features: new WebFeaturesRepository(repository),
    };
  }
  const recoveryUrl = config.TELEGRAM_COMMERCE_RECOVERY_URL ??
    (config.WEB_N8N_WEBHOOK_URL ? new URL('telegram-credit-recovery',config.WEB_N8N_WEBHOOK_URL.replace(/\/+$/,'')).href : null);
  const creditRepository = new MediaCommerceRepository();
  const recoverTelegram = recoveryUrl ? async () => dispatchTelegramCreditRecovery(
    await creditRepository.pendingTelegramCreditFulfillments(20), recoveryUrl, config.INTERNAL_API_KEY_HEADER, config.INTERNAL_API_KEY,
  ) : undefined;
  const recoveryError = () => app.log.error('Commerce recovery temporarily unavailable');
  if (recoverTelegram && !web?.commerce) {
    let stop: (()=>Promise<void>) | undefined;
    app.addHook('onReady',async()=>{stop=startCommerceRecovery(recoverTelegram,recoveryError);});
    app.addHook('onClose',async()=>{await stop?.();});
  }
  if (web) {
    registerWebCors(app, config.WEB_ALLOWED_ORIGINS);
    registerWebRoutes(app, {
      ...web,
      localization: web.localization ?? localizationService,
    });
    if (web.features) registerWebFeatures(app, {
      ...web, features: web.features, telegramClientId: config.TELEGRAM_LOGIN_CLIENT_ID,
      recheckRegistration: config.webCredits.enabled,
      telegramVerifier: web.telegramVerifier ?? new TelegramLoginVerifier(config.TELEGRAM_LOGIN_CLIENT_ID),
    });
    if (web.commerce) {
      registerWebCommerceRoutes(app, { ...web, commerce: web.commerce });
      registerWebEngineRoutes(app,new WebEngineBridge(web.commerce));
      const commerce=web.commerce;
      app.addHook('onReady',async()=>{commerce.start(recoverTelegram,recoveryError);});
      app.addHook('onClose',async()=>{await commerce.stop();});
    }
    const worker = web.deliveryWorker;
    if (worker) {
      app.addHook("onReady", async () => { worker.start(); });
      app.addHook("onClose", async () => { await worker.stop(); });
    }
  }

  return app;
}

if (process.env.NODE_ENV !== "test") {
  const app = buildApp();
  const shutdown = async () => {
    await app.close();
    await sql.end({ timeout: 5 });
  };

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void shutdown().finally(() => process.exit(0));
    });
  }

  app
    .listen({
      host: config.HOST,
      port: config.PORT,
    })
    .catch((error) => {
      app.log.error({ code: safeErrorCode(error) }, 'Gateway startup failed');
      process.exit(1);
    });
}
