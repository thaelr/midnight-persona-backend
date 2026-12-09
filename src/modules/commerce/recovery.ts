// One sweep services both channels. Telegram resumes only an existing durable purchase.
export function startCommerceRecovery(sweep: () => Promise<void>, onError: (error: unknown) => void) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: Promise<void>;
  const run = () => {
    current = sweep().catch(onError).finally(() => {
      if (!stopped) { timer = setTimeout(run, 5000); timer.unref(); }
    });
  };
  run();
  return async () => { stopped = true; clearTimeout(timer); await current; };
}

export async function dispatchTelegramCreditRecovery(
  purchases: ReadonlyArray<{purchase_id:string}>, url:string, header:string, key:string, transport: typeof fetch = fetch,
) {
  let failed = false;
  // A stuck purchase must not prevent the rest of the batch from reaching n8n.
  for (let start=0; start<purchases.length; start+=4) {
    const result = await Promise.allSettled(purchases.slice(start,start+4).map(async ({purchase_id}) => {
      const response = await transport(url,{method:'POST',headers:{'content-type':'application/json',[header]:key},
        redirect:'error',signal:AbortSignal.timeout(10000),body:JSON.stringify({purchase_id})});
      if (!response.ok) throw new Error('telegram_credit_recovery_unavailable');
    }));
    if (result.some(item=>item.status==='rejected')) failed=true;
  }
  if (failed) throw new Error('telegram_credit_recovery_unavailable');
}
