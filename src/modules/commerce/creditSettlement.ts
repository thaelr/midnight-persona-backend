import {queryRows, type sql} from '../../db.js';
import {InsufficientCreditsError, WebError} from '../../web/types.js';

export async function debitCreditPurchase(db: Pick<typeof sql,'unsafe'>, purchaseId: string, price: number) {
  let settled;
  try {
    [settled] = await queryRows(db, 'SELECT balance::text,held,debited FROM app_private.credit_debit($1::uuid)', [purchaseId]);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code==='P0001' && error.message==='purchase_pending') {
      throw new WebError(409,'purchase_pending');
    }
    throw error;
  }
  if (settled?.held) throw new WebError(409,'credit_hold');
  const balance = Number(settled?.balance);
  if (!Number.isSafeInteger(balance) || balance<0) throw new WebError(500,'invalid_credit_balance');
  if (!settled?.debited) {
    if (balance<price) throw new InsufficientCreditsError(price,balance);
    throw new WebError(409,'payment_confirmation_conflict');
  }
  return balance;
}
