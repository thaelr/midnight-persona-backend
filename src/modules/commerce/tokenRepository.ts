import type { InteractionTokenRow, LoadedCallbackToken, LoadedInvoiceToken, StoredInvoiceToken } from '../../mediaCommerceTypes.js';
import type { TransactionSql } from 'postgres';
import { invoiceSubscriptionTier } from './paymentFlow.js';
import { lockFullSubscriptionState } from '../access/accessRepository.js';
import { sql } from '../../db.js';
import { asJsonValue, parseStrictJsonObject } from '../../mediaCommerceRepository/shared.js';
import type { QueryClient, SbpCheckoutCreationClaim, UpsertInvoiceTokenBatchInput, UpsertInvoiceTokenInput } from '../../mediaCommerceRepository/shared.js';
import { normalizePositiveInteger } from '../../numeric.js';
import { MediaRepositoryContractError } from '../../mediaCommerceRepository/errors.js';

export class MediaInteractionTokenRepository {
  constructor(private readonly query: QueryClient) {}

  private async storePayableInvoices(inputs: UpsertInvoiceTokenInput[],
    store: (query: QueryClient | TransactionSql, items: UpsertInvoiceTokenInput[]) => Promise<StoredInvoiceToken[]>,
  ): Promise<StoredInvoiceToken[]> {
    const baseInputs = inputs.filter(item => item.action_kind === 'subscription_payment' && invoiceSubscriptionTier(item.payload_json) === 'base');
    if (!baseInputs.length) return store(this.query, inputs);

    return this.query.begin(async tx => {
      const chatIds = [...new Set(baseInputs.map(item => item.chat_id))];
      const full = await lockFullSubscriptionState(tx, chatIds);
      const blocked = new Set(baseInputs.filter(item => full.get(item.chat_id) !== false).map(item => item.token));
      if (!blocked.size) return store(tx, inputs);

      // Existing paid receipts can be recovered even though a fresh Base checkout is prohibited.
      const receipts = await tx<{token: string; chat_id: string}[]>`
        SELECT token, chat_id FROM public.interaction_tokens WHERE token = ANY(${[...blocked]}::text[])
          AND kind = 'invoice_payload' AND action_kind = 'subscription_payment' AND status IN ('paid', 'fulfilled')
        ORDER BY token FOR SHARE`;
      const receiptChats = new Map(receipts.map(row => [row.token, Number(row.chat_id)]));
      const eligible = inputs.filter(item => !blocked.has(item.token) || receiptChats.get(item.token) === item.chat_id);
      return eligible.length ? store(tx, eligible) : [];
    });
  }

  private validateInvoiceTokenInput(
    input: UpsertInvoiceTokenInput,
  ): UpsertInvoiceTokenInput {
    if (input.payment_source !== "stars" && input.payment_source !== "sbp") {
      throw new MediaRepositoryContractError("media_upsert_invoice_token", {
        field: "payment_source",
        reason: "invalid",
      });
    }
    if (input.currency !== "XTR" && input.currency !== "RUB") {
      throw new MediaRepositoryContractError("media_upsert_invoice_token", {
        field: "currency",
        reason: "invalid",
      });
    }
    if (normalizePositiveInteger(input.amount) == null) {
      throw new MediaRepositoryContractError("media_upsert_invoice_token", {
        field: "amount",
        reason: "invalid",
      });
    }

    return {
      ...input,
      payload_json: parseStrictJsonObject(
        input.payload_json,
        "media_upsert_invoice_token",
      ),
    };
  }

  async upsertCallbackTokens(tokenRows: InteractionTokenRow[]): Promise<number> {
    const rows = await this.query<Array<{ inserted_count: number }>>`
      SELECT public.media_upsert_callback_tokens(
        ${sql.json(asJsonValue(tokenRows))}
      ) AS inserted_count
    `;

    return rows[0]?.inserted_count ?? 0;
  }

  async upsertInvoiceToken(
    input: UpsertInvoiceTokenInput,
  ): Promise<StoredInvoiceToken | null> {
    const normalizedInput = this.validateInvoiceTokenInput(input);

    const rows = await this.storePayableInvoices([normalizedInput], query => query<StoredInvoiceToken[]>`
      SELECT *
      FROM public.media_upsert_invoice_token(
        ${normalizedInput.token}::text,
        ${normalizedInput.kind}::text,
        ${normalizedInput.chat_id}::bigint,
        ${normalizedInput.scene_session_id}::text,
        ${normalizedInput.turn_no}::bigint,
        ${normalizedInput.scene_turn_no}::smallint,
        ${sql.json(asJsonValue(normalizedInput.payload_json))},
        ${normalizedInput.action_kind}::text,
        ${normalizedInput.sku}::text,
        ${normalizedInput.payment_source ?? null}::text,
        ${normalizedInput.amount ?? null}::integer,
        ${normalizedInput.currency ?? null}::text,
        ${normalizedInput.amount_xtr}::integer,
        ${normalizedInput.telegram_invoice_payload}::text,
        ${normalizedInput.checkout_url ?? null}::text,
        ${normalizedInput.external_payment_id ?? null}::text,
        ${normalizedInput.expires_at}::timestamptz,
        ${normalizedInput.invoice_title}::text,
        ${normalizedInput.invoice_description}::text,
        ${normalizedInput.invoice_label}::text,
        ${normalizedInput.invoice_button_text}::text
      )
    `);

    return rows[0] ?? null;
  }

  async upsertInvoiceTokens(
    inputs: UpsertInvoiceTokenBatchInput,
  ): Promise<StoredInvoiceToken[]> {
    if (inputs.length === 0) {
      return [];
    }

    const normalizedInputs = inputs.map((input) => this.validateInvoiceTokenInput(input));

    return this.storePayableInvoices(normalizedInputs, (query, items) => query<StoredInvoiceToken[]>`
      SELECT *
      FROM public.media_upsert_invoice_tokens(
        ${sql.json(asJsonValue(items))}
      )
    `);
  }

  private async loadInteractionToken(
    token: string | null,
    chatId: number | null,
  ): Promise<(LoadedCallbackToken & Partial<LoadedInvoiceToken>) | null> {
    const rows = await this.query<Array<LoadedCallbackToken & Partial<LoadedInvoiceToken>>>`
      SELECT loaded.*, receipt.payload_json->>'panel' AS fulfilled_daily_photo_panel
      FROM public.media_load_interaction_token(
        ${token}::text,
        ${chatId}::bigint
      ) AS loaded
      LEFT JOIN public.interaction_tokens AS receipt
        ON loaded.kind = 'button_callback'
        AND loaded.action_kind IN ('photo_request', 'photo_regen')
        AND receipt.token = 'quota_' || md5(loaded.chat_id::text || ':' || loaded.token)
        AND receipt.chat_id = loaded.chat_id AND receipt.scene_session_id = loaded.scene_session_id
        AND receipt.kind = 'button_callback' AND receipt.action_kind = 'daily_photo_reservation'
        AND receipt.status = 'fulfilled' AND receipt.fulfilled_at IS NOT NULL
    `;

    return rows[0] ?? null;
  }

  async loadCallbackToken(
    token: string | null,
    chatId: number | null,
  ): Promise<LoadedCallbackToken | null> {
    const row = await this.loadInteractionToken(token, chatId);
    const deliveredPanel = normalizePositiveInteger(row?.fulfilled_daily_photo_panel);
    return row
      ? {
          ...(deliveredPanel != null ? {fulfilled_daily_photo_panel: deliveredPanel} : {}),
          requested_token: row.requested_token,
          token: row.token,
          kind: row.kind,
          chat_id: row.chat_id,
          scene_session_id: row.scene_session_id,
          turn_no: row.turn_no,
          payload_json: row.found
            ? parseStrictJsonObject(row.payload_json, "media_load_interaction_token")
            : row.payload_json,
          status: row.status,
          action_kind: row.action_kind,
          expires_at: row.expires_at,
          found: row.found,
        }
      : null;
  }

  async loadCallbackTokens(
    tokens: string[],
    chatId: number | null,
  ): Promise<LoadedCallbackToken[]> {
    if (tokens.length === 0) return [];

    const rows = await this.query<LoadedCallbackToken[]>`
      SELECT loaded.*
      FROM jsonb_array_elements_text(${sql.json(asJsonValue(tokens))}::jsonb)
        WITH ORDINALITY AS requested(value, position)
      CROSS JOIN LATERAL public.media_load_interaction_token(
        requested.value,
        ${chatId}::bigint
      ) AS loaded
      ORDER BY requested.position
    `;

    return rows.map((row) => ({
      requested_token: row.requested_token,
      token: row.token,
      kind: row.kind,
      chat_id: row.chat_id,
      scene_session_id: row.scene_session_id,
      turn_no: row.turn_no,
      payload_json: row.found
        ? parseStrictJsonObject(row.payload_json, "media_load_interaction_token")
        : row.payload_json,
      status: row.status,
      action_kind: row.action_kind,
      expires_at: row.expires_at,
      found: row.found,
    }));
  }

  async loadInvoiceToken(
    token: string | null,
    chatId: number | null,
  ): Promise<LoadedInvoiceToken | null> {
    const rows = await this.query<LoadedInvoiceToken[]>`
      SELECT invoice.*, app_private.can_queue_base(invoice.token) AS merged_base_invoice
      FROM public.media_load_invoice_token(
        ${token}::text,
        ${chatId}::bigint
      ) invoice
    `;
    const row = rows[0] ?? null;
    return row
      ? {
          ...(row.merged_base_invoice?{merged_base_invoice:true}:{}),
          requested_token: row.requested_token,
          token: row.token,
          kind: row.kind,
          chat_id: row.chat_id,
          scene_session_id: row.scene_session_id,
          turn_no: row.turn_no,
          payload_json: row.found
            ? parseStrictJsonObject(row.payload_json, "media_load_invoice_token")
            : row.payload_json,
          status: row.status,
          action_kind: row.action_kind,
          failure_reason: row.failure_reason ?? null,
          sku: row.sku ?? null,
          payment_source: row.payment_source ?? null,
          amount: row.amount ?? null,
          currency: row.currency ?? null,
          checkout_url: row.checkout_url ?? null,
          external_payment_id: row.external_payment_id ?? null,
          amount_xtr: row.amount_xtr ?? null,
          expires_at: row.expires_at,
          telegram_invoice_message_id: row.telegram_invoice_message_id ?? null,
          found: row.found,
        }
      : null;
  }

  async loadInvoiceTokenByExternalPaymentId(
    externalPaymentId: string | null,
  ): Promise<LoadedInvoiceToken | null> {
    const rows = await this.query<LoadedInvoiceToken[]>`
      SELECT invoice.*, app_private.can_queue_base(invoice.token) AS merged_base_invoice
      FROM public.media_load_invoice_token_by_external_payment_id(
        ${externalPaymentId}::text
      ) invoice
    `;

    const row = rows[0] ?? null;
    return row
      ? {
          ...(row.merged_base_invoice?{merged_base_invoice:true}:{}),
          requested_token: row.requested_token,
          token: row.token,
          kind: row.kind,
          chat_id: row.chat_id,
          scene_session_id: row.scene_session_id,
          turn_no: row.turn_no,
          payload_json: row.found
            ? parseStrictJsonObject(
                row.payload_json,
                "media_load_invoice_token_by_external_payment_id",
              )
            : row.payload_json,
          status: row.status,
          action_kind: row.action_kind,
          failure_reason: row.failure_reason ?? null,
          sku: row.sku ?? null,
          payment_source: row.payment_source ?? null,
          amount: row.amount ?? null,
          currency: row.currency ?? null,
          checkout_url: row.checkout_url ?? null,
          external_payment_id: row.external_payment_id ?? null,
          amount_xtr: row.amount_xtr ?? null,
          expires_at: row.expires_at,
          telegram_invoice_message_id: row.telegram_invoice_message_id ?? null,
          found: row.found,
        }
      : null;
  }

  async storeInvoiceLinks(
    items: Array<{
      token: string;
      chat_id: number;
      invoice_link?: string | null;
      checkout_url?: string | null;
      external_payment_id?: string | null;
      expires_at?: string | null;
    }>,
  ): Promise<number> {
    const rows = await this.query<Array<{ updated_count: number }>>`
      SELECT public.media_store_invoice_links(
        ${sql.json(asJsonValue(items))}
      ) AS updated_count
    `;

    return rows[0]?.updated_count ?? 0;
  }

  async loadActiveSubscriptionOfferId(chatId: number, tier?: 'base' | 'full'): Promise<string | null> {
    const rows = await this.query<Array<{ active_subscription_offer_id: string | null }>>`
      SELECT cs.active_subscription_offer_id
      FROM public.chat_state cs
      WHERE cs.chat_id = ${chatId}::bigint
        AND NOT (${tier === 'base'} AND EXISTS (
          SELECT 1 FROM public.users account
          CROSS JOIN LATERAL app_private.subscription_plan(account,statement_timestamp()) plan
          WHERE account.user_id = cs.user_id
            AND plan.expires_at > now() AND plan.tier='full'
        ))
      LIMIT 1
    `;

    return rows[0]?.active_subscription_offer_id ?? null;
  }

  async claimSbpCheckoutCreation(
    token: string | null,
    chatId: number | null,
  ): Promise<SbpCheckoutCreationClaim | null> {
    const rows = await this.query<SbpCheckoutCreationClaim[]>`
      SELECT *
      FROM public.media_claim_sbp_checkout_creation(
        ${token}::text,
        ${chatId}::bigint
      )
    `;

    return rows[0] ?? null;
  }

  async releaseSbpCheckoutCreation(
    token: string | null,
    chatId: number | null,
  ): Promise<number> {
    const rows = await this.query<Array<{ updated_count: number }>>`
      SELECT public.media_release_sbp_checkout_creation(
        ${token}::text,
        ${chatId}::bigint
      ) AS updated_count
    `;

    return rows[0]?.updated_count ?? 0;
  }

  async markSbpCheckoutCreationUncertain(
    token: string,
    chatId: number,
  ): Promise<number> {
    const rows = await this.query<Array<{ updated_count: number }>>`
      SELECT public.media_mark_sbp_checkout_creation_uncertain(
        ${token}::text,
        ${chatId}::bigint
      ) AS updated_count
    `;

    return rows[0]?.updated_count ?? 0;
  }

  async loadStoredInvoiceTokens(tokens: string[]): Promise<StoredInvoiceToken[]> {
    if (tokens.length === 0) {
      return [];
    }

    const rows = await this.query<StoredInvoiceToken[]>`
      SELECT invoice.*,app_private.can_queue_base(invoice.token) AS merged_base_invoice
      FROM public.media_load_stored_invoice_tokens(
        ${sql.json(asJsonValue(tokens))}
      ) invoice
    `;

    return rows.map((row) => ({
      ...row,
      payload_json: parseStrictJsonObject(
        row.payload_json,
        "media_load_stored_invoice_tokens",
      ),
    }));
  }

  /** A CRD-only catalog has no invoice. Bind the confirmed message to the issued subscription offer. */
  async storeCreditOfferMessageId(tokens: string[], chatId: number, messageId: number): Promise<number> {
    const unique = [...new Set(tokens)];
    if (!unique.length) return 0;
    const result = await this.query<{chat_id: number}[]>`
      WITH candidate AS (
        SELECT t.payload_json->>'offer_id' AS offer_id
        FROM public.interaction_tokens t
        WHERE t.chat_id=${chatId} AND t.token=ANY(${unique}::text[])
          AND t.kind='button_callback' AND t.action_kind='commerce_credit_pay' AND t.status='active'
          AND (t.expires_at IS NULL OR t.expires_at>now())
          AND t.payload_json->>'subscription_tier' IN ('base','full')
          AND t.payload_json->>'surface' IN ('subscription','daily_messages')
          AND NULLIF(t.payload_json->>'offer_id','') IS NOT NULL
          AND (t.payload_json->>'target_message_id' IS NULL OR t.payload_json->>'target_message_id'=${String(messageId)})
      ), offer AS (
        SELECT min(offer_id) AS offer_id FROM candidate
        HAVING count(*)=${unique.length} AND count(DISTINCT offer_id)=1
      )
      UPDATE public.chat_state AS cs SET active_subscription_offer_id=offer.offer_id,
        active_subscription_offer_message_id=${messageId}
      FROM offer WHERE cs.chat_id=${chatId} AND cs.source='telegram'
        AND (cs.active_subscription_offer_message_id IS NULL OR cs.active_subscription_offer_message_id<=${messageId})
        AND (cs.active_subscription_offer_id IS DISTINCT FROM offer.offer_id OR cs.active_subscription_offer_message_id=${messageId})
      RETURNING cs.chat_id`;
    return result.length;
  }

  async storeSubscriptionOfferMessageId(
    tokens: string[],
    chatId: number,
    offerMessageId: number,
  ): Promise<number> {
    if (tokens.length === 0) {
      return 0;
    }

    const rows = await this.query<Array<{ updated_count: number }>>`
      SELECT public.media_store_subscription_offer_message_id(
        ${sql.json(asJsonValue(tokens))},
        ${chatId}::bigint,
        ${offerMessageId}::bigint
      ) AS updated_count
    `;

    return rows[0]?.updated_count ?? 0;
  }

  async clearActiveSubscriptionOffer(
    chatId: number,
    offerId: string | null,
  ): Promise<number> {
    const rows = await this.query<Array<{ cleared_count: number }>>`
      SELECT public.media_clear_active_subscription_offer(
        ${chatId}::bigint,
        ${offerId}::text
      ) AS cleared_count
    `;

    return rows[0]?.cleared_count ?? 0;
  }
}
