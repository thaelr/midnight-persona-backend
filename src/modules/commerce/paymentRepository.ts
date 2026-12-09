import type { PaidInvoiceToken } from '../../mediaCommerceTypes.js';
import type { TransactionSql } from 'postgres';
import { invoiceSubscriptionTier } from './paymentFlow.js';
import { lockFullSubscriptionState } from '../access/accessRepository.js';
import type { MarkInvoicePaidInput, QueryClient, RecordSbpProviderEventInput, StorePrecheckoutResultInput } from '../../mediaCommerceRepository/shared.js';

export class MediaPaymentRepository {
  constructor(private readonly query: QueryClient) {}

  async storePrecheckoutResult(input: StorePrecheckoutResultInput): Promise<void> {
    await this.query`
      SELECT public.media_store_precheckout_result(
        ${input.token}::text,
        ${input.pre_checkout_query_id}::text,
        ${input.ok}::boolean,
        ${input.error_message}::text
      )
    `;
  }

  async markInvoicePaid(input: MarkInvoicePaidInput): Promise<PaidInvoiceToken | null> {
    const claim = (query: QueryClient | TransactionSql) => query<PaidInvoiceToken[]>`
      SELECT *
      FROM public.media_mark_invoice_paid(
        ${input.token}::text,
        ${input.chat_id}::bigint,
        ${input.expected_kind}::text,
        ${input.expected_action_kind}::text,
        ${input.payment_source ?? null}::text,
        ${input.telegram_payment_charge_id ?? null}::text,
        ${input.provider_payment_charge_id ?? null}::text,
        ${input.external_payment_id ?? null}::text,
        ${input.payment_currency ?? null}::text,
        ${input.payment_total_amount ?? null}::integer,
        ${input.checkout_url ?? null}::text
      )
    `;

    return this.query.begin(async tx => {
      const [chat] = await tx<{ user_id: string }[]>`
        SELECT user_id FROM public.chat_state WHERE chat_id=${input.chat_id}::bigint FOR UPDATE`;
      if (!chat) return null;
      await tx`SELECT app_private.lock_account_owner(${chat.user_id}::varchar)`;
      const full = input.expected_action_kind === 'subscription_payment'
        ? await lockFullSubscriptionState(tx, [input.chat_id]) : null;
      const paid = (await claim(tx))[0];
      if (!paid) {
        if (input.payment_source !== 'stars' || !input.telegram_payment_charge_id || input.payment_currency !== 'XTR') return null;
        // A rejected precheckout can close the invoice while Telegram is still
        // delivering a previously confirmed charge. Retain proof for review.
        const [late] = await tx<PaidInvoiceToken[]>`
          UPDATE public.interaction_tokens t SET status='paid',paid_at=COALESCE(paid_at,clock_timestamp()),
            consumed_at=COALESCE(consumed_at,clock_timestamp()),failure_reason='duplicate_payment_requires_review',
            telegram_payment_charge_id=${input.telegram_payment_charge_id},
            telegram_provider_payment_charge_id=COALESCE(telegram_provider_payment_charge_id,${input.provider_payment_charge_id??null})
          WHERE token=${input.token} AND chat_id=${input.chat_id} AND kind='invoice_payload'
            AND action_kind=${input.expected_action_kind} AND payment_source='stars' AND currency='XTR'
            AND amount=${input.payment_total_amount??null} AND
            (status IN ('failed','canceled') OR (status='paid' AND failure_reason='duplicate_payment_requires_review' AND telegram_payment_charge_id=${input.telegram_payment_charge_id}))
            AND (telegram_payment_charge_id IS NULL OR telegram_payment_charge_id=${input.telegram_payment_charge_id})
            AND app_private.competing_credit_payment(token)
            AND NOT EXISTS(SELECT FROM public.interaction_tokens other WHERE other.token<>t.token AND other.telegram_payment_charge_id=${input.telegram_payment_charge_id})
          RETURNING t.*`;
        return late ?? null;
      }
      const [conflict] = await tx<{ failure_reason: string }[]>`
        UPDATE public.interaction_tokens SET failure_reason = 'duplicate_payment_requires_review'
        WHERE token = ${paid.token} AND status = 'paid' AND app_private.competing_credit_payment(token)
        RETURNING failure_reason`;
      if (conflict) return { ...paid, failure_reason: conflict.failure_reason };
      if (full?.get(input.chat_id) && invoiceSubscriptionTier(paid.payload_json) === 'base') {
        // Persist the conflict together with the provider's successful claim, even if fulfillment never starts.
        await tx`UPDATE public.interaction_tokens SET failure_reason = 'paid_subscription_requires_review'
          WHERE token = ${paid.token} AND chat_id = ${paid.chat_id}::bigint AND status = 'paid'
            AND NOT app_private.can_queue_base(token)`;
      }
      return paid ?? null;
    });
  }

  async markSbpInvoiceCanceled(externalPaymentId: string): Promise<number> {
    const rows = await this.query<Array<{ updated_count: number }>>`
      SELECT public.media_mark_sbp_invoice_canceled(
        ${externalPaymentId}::text
      ) AS updated_count
    `;
    return rows[0]?.updated_count ?? 0;
  }

  async markSbpInvoiceExpired(token: string, chatId: number): Promise<number> {
    const rows = await this.query<Array<{ updated_count: number }>>`
      SELECT public.media_mark_sbp_invoice_expired(
        ${token}::text,
        ${chatId}::bigint
      ) AS updated_count
    `;
    return rows[0]?.updated_count ?? 0;
  }

  async recordSbpStatusConflict(
    externalPaymentId: string,
    providerStatus: string,
  ): Promise<number> {
    const rows = await this.query<Array<{ updated_count: number }>>`
      SELECT public.media_record_sbp_status_conflict(
        ${externalPaymentId}::text,
        ${providerStatus}::text
      ) AS updated_count
    `;
    return rows[0]?.updated_count ?? 0;
  }

  async recordSbpProviderEvent(input: RecordSbpProviderEventInput): Promise<number> {
    const rows = await this.query<Array<{ updated_count: number }>>`
      SELECT public.media_record_sbp_provider_event(
        ${input.external_payment_id}::text,
        ${input.provider_status}::text,
        ${input.provider_amount}::numeric,
        ${input.provider_currency}::text,
        ${input.provider_payment_method ?? null}::integer
      ) AS updated_count
    `;
    return rows[0]?.updated_count ?? 0;
  }
}
