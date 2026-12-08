import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { WebAuthError, type WebAuthenticator } from "./auth.js";
import type { LocalizationService } from "../localization.js";
import { WebError, type WebIdentity, type WebRepositoryContract } from "./types.js";

export type WebRoutesOptions = {
  authenticator: WebAuthenticator;
  repository: WebRepositoryContract;
  localization: Pick<
    LocalizationService,
    "getNamespace" | "getExactNamespace" | "getEnabledLanguages" | "isEnabledLanguage"
  >;
};

const clientId = z.string().trim().min(1).max(128);
const chatCode = z.string().regex(/^c[a-z0-9]{7}$/u);
const codeParams = z.object({ chat_code: chatCode }).strict();
const characterId = z.coerce.number().int().positive().max(32767);
const sceneMode = z.enum(["fast", "roleplay"]);
const pageLimit = z.coerce.number().int().min(1).max(100).optional();
const localeParam = z.string().regex(/^[a-z][a-z0-9-]*$/u);
const namespaceParam = z.string().regex(/^[a-z][a-z0-9_.-]*$/u);
const PUBLIC_LOCALIZATION_NAMESPACES = new Set(["telegram", "web", "commerce"]);

function publicLocalizationCopy(namespace: string, dictionary: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(dictionary);
  delete copy._language;
  if (namespace !== "telegram") return copy;
  const promo = copy.promo;
  if (promo && typeof promo === "object" && !Array.isArray(promo)) delete (promo as Record<string, unknown>).effect_id;
  const gallery = copy.character_gallery;
  if (gallery && typeof gallery === "object" && !Array.isArray(gallery)) {
    delete (gallery as Record<string, unknown>).order;
    delete (gallery as Record<string, unknown>).vote_url;
  }
  const sceneMode = copy.scene_mode;
  if (sceneMode && typeof sceneMode === "object" && !Array.isArray(sceneMode)) {
    const transition = (sceneMode as Record<string, unknown>).transition;
    if (transition && typeof transition === "object" && !Array.isArray(transition)) {
      for (const value of Object.values(transition)) {
        if (value && typeof value === "object" && !Array.isArray(value)) delete (value as Record<string, unknown>).effect_id;
      }
    }
  }
  return copy;
}

export function registerWebRoutes(app: FastifyInstance, options: WebRoutesOptions): void {
  void app.register(async (scope) => {
    const identities = new WeakMap<FastifyRequest, WebIdentity>();
    const users = new WeakMap<FastifyRequest, string>();
    const repository = options.repository;
    const user = (request: FastifyRequest): string => {
      const id = users.get(request);
      if (!id) throw new WebError(409, "bootstrap_required");
      return id;
    };
    const consent = async (request: FastifyRequest): Promise<string> => {
      const id = user(request);
      const profile = await repository.getMe(id);
      if (!profile.terms_accepted_at && !profile.language_confirmed_at) {
        throw new WebError(403, "language_selection_required");
      }
      if (!profile.age_confirmed_at) throw new WebError(403, "age_confirmation_required");
      if (!profile.terms_accepted_at) throw new WebError(403, "terms_acceptance_required");
      return id;
    };
    scope.addHook("onRequest", async (request, reply) => {
      const isPublicLocalization = request.routeOptions.url
        === "/web/localizations/:locale/:namespace"
        || request.routeOptions.url === "/web/localizations";
      reply.header("Cache-Control", isPublicLocalization ? "public, max-age=60" : "no-store");
      if (isPublicLocalization) return;
      reply.header("Vary", "Authorization");
      const identity = await options.authenticator.verify(request.headers.authorization);
      identities.set(request, identity);
      if (request.routeOptions.url !== "/web/auth/bootstrap") {
        const userId = await repository.resolveIdentity(identity.auth_user_id,identity.verified_telegram_id);
        if (!userId) throw new WebError(409, "bootstrap_required");
        users.set(request, userId);
      }
    });
    scope.setErrorHandler((error, request, reply) => {
      if (error instanceof WebError || error instanceof WebAuthError) {
        return reply.status(error.statusCode).send({ error: error.code, ...(error instanceof WebError && error.details ? {details:error.details} : {}) });
      }
      if (error instanceof z.ZodError) {
        return reply.status(400).send({ error: "invalid_request", issues: error.issues.map(({ path, message }) => ({ path, message })) });
      }
      if (typeof error === "object" && error != null && "statusCode" in error
        && (error.statusCode === 400 || error.statusCode === 413 || error.statusCode === 415)) {
        return reply.status(error.statusCode).send({ error: "invalid_request" });
      }
      // Do not serialize SQL errors, auth bearer headers, or private model inputs.
      request.log.error({ request_id: request.id }, "Web API operation failed");
      return reply.status(500).send({ error: "internal_error", request_id: request.id });
    });

    scope.get("/web/localizations", async () => ({
      languages: (await options.localization.getEnabledLanguages())
        .map(({ locale, display_name }) => ({ locale, display_name })),
    }));

    scope.get("/web/localizations/:locale/:namespace", async (request) => {
      const params = z.object({
        locale: localeParam,
        namespace: namespaceParam,
      }).strict().parse(request.params);
      if (!PUBLIC_LOCALIZATION_NAMESPACES.has(params.namespace)
        || !await options.localization.isEnabledLanguage(params.locale)) {
        throw new WebError(404, "localization_not_found");
      }
      const dictionary = params.namespace === "telegram"
        ? await options.localization.getNamespace(params.locale, params.namespace)
        : (await options.localization.getExactNamespace(params.locale, params.namespace)) ?? {};
      return {
        locale: params.locale,
        namespace: params.namespace,
        copy: publicLocalizationCopy(params.namespace, dictionary),
      };
    });

    scope.post("/web/auth/bootstrap", async (request) => {
      z.object({}).strict().parse(request.body ?? {});
      return repository.bootstrap(identities.get(request)!);
    });
    scope.get("/web/me", async (request) => repository.getMe(user(request),identities.get(request)));
    scope.post("/web/me/account-merge/ack", async request => {
      const { merge_id } = z.object({ merge_id: z.string().uuid() }).strict().parse(request.body);
      await repository.acknowledgeAccountMerge(user(request), merge_id);
      return { acknowledged: true };
    });
    scope.post("/web/chats/:chat_code/content-views", async request => {
      const { chat_code } = codeParams.parse(request.params);
      const view = z.object({ view_id: z.string().uuid(), kind: z.enum(['photo', 'video']), content_id: z.string().uuid() }).strict().parse(request.body);
      await repository.recordContentView(user(request), chat_code, view);
      return { recorded: true };
    });
    scope.patch("/web/me", async (request) => {
      const patch = z.object({ display_name: z.string().trim().min(1).max(120).optional(), profile_text: z.string().trim().max(2000).optional(), language: localeParam.optional() })
        .strict().refine((value) => Object.keys(value).length > 0).parse(request.body);
      if (patch.language && !await options.localization.isEnabledLanguage(patch.language)) {
        throw new WebError(400, "unsupported_language");
      }
      return repository.updateMe(user(request), patch, identities.get(request));
    });
    scope.post("/web/me/confirm-age", async (request) => {
      z.object({ confirmed: z.literal(true) }).strict().parse(request.body);
      return repository.confirmAge(user(request), identities.get(request));
    });
    scope.post("/web/me/accept-terms", async (request) => {
      z.object({ accepted: z.literal(true) }).strict().parse(request.body);
      return repository.acceptTerms(user(request), identities.get(request));
    });
    scope.get("/web/characters", async (request) => ({ characters: await repository.listCharacters(user(request)) }));
    scope.get("/web/characters/:character_i", async (request) => {
      const params = z.object({ character_i: characterId }).strict().parse(request.params);
      return repository.getCharacter(user(request), params.character_i);
    });
    scope.get("/web/chats", async (request) => ({ chats: await repository.listChats(user(request)) }));
    scope.post("/web/chats", async (request, reply) => {
      const input = z.object({ character_i: characterId, scene_mode: sceneMode, client_message_id: clientId.optional() }).strict().parse(request.body);
      const result = await repository.createChat(await consent(request), input.character_i, input.scene_mode, input.client_message_id ?? randomUUID());
      return reply.status(result.operation ? 202 : 200).send(result);
    });
    scope.get("/web/chats/:chat_code", async (request) => {
      const params = codeParams.parse(request.params);
      return repository.getChat(user(request), params.chat_code);
    });
    scope.post("/web/chats/:chat_code/reset", async (request, reply) => {
      const params = codeParams.parse(request.params);
      const input = z.object({ client_message_id: clientId, scene_mode: sceneMode.optional() }).strict().parse(request.body);
      const operation = await repository.enqueue(await consent(request), params.chat_code, "reset", input.client_message_id, undefined, input.scene_mode,identities.get(request));
      return reply.status(202).send(operation);
    });
    scope.get("/web/chats/:chat_code/messages", async (request) => {
      const params = codeParams.parse(request.params);
      const query = z.object({ before: z.string().min(1).max(256).optional(), limit: pageLimit }).strict().parse(request.query);
      return repository.history(user(request), params.chat_code, query.before, query.limit);
    });
    scope.post("/web/chats/:chat_code/messages", { bodyLimit: 32_768 }, async (request, reply) => {
      const params = codeParams.parse(request.params);
      const input = z.object({ client_message_id: clientId, text: z.string().trim().min(1).max(4000) }).strict().parse(request.body);
      const operation = await repository.enqueue(await consent(request), params.chat_code, "message", input.client_message_id, input.text,undefined,identities.get(request));
      return reply.status(202).send(operation);
    });
    scope.get("/web/chats/:chat_code/events", async (request) => {
      const params = codeParams.parse(request.params);
      const query = z.object({ after: z.string().regex(/^\d{1,20}$/u).optional(), limit: pageLimit,
        operation_ids:z.string().max(1849).transform(value=>value.split(',')).pipe(z.array(z.string().uuid()).min(1).max(50)).optional() }).strict().parse(request.query);
      return repository.events(user(request), params.chat_code, query.after, query.limit,query.operation_ids);
    });
    scope.get("/web/chats/:chat_code/continuation", async (request) => {
      const params = codeParams.parse(request.params);
      return repository.continuation(user(request), params.chat_code);
    });
  });
}
