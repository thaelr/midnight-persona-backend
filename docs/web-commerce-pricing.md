# Commerce pricing configuration

Gateway reads three JSON variables when it starts. Keep the previous deployment and its configuration available for rollback. The current Web client expects the linear top-up contract. Keep the new credit catalog out of production until Web supports the contract below and all pending-order recovery paths have been verified in staging.

## Railway variables

`WEB_CREDIT_PACKAGES_JSON` uses cents and kopecks. For new Web top-ups, `custom_unit_minor` also accepts `USDT` in hundredths of a USDT. `minimum_payment_minor` sets the lower bound for custom payments by provider (499 for PaymentWings, 9900 for SBP, 199 for NOWPayments by default). The hosted checkout can apply its own fee or network minimum. Apply the MP-DB Web NOWPayments USDT migration before enabling the new Gateway and Web checkout. The invoice token stores hundredths of a USDT, while the immutable quote and signed provider proof store the amount in USDT. The optional `max_base` retains a lower existing cap. Set it only if the previous `WEB_CREDIT_TOPUP_MAX` had an explicit value. If that cap is below 5000, resolve the conflict with the 5000-credit package before deployment.

```json
{
  "registration_reward": 200,
  "custom_min": 100,
  "custom_unit_minor": {"USD": 1, "RUB": 80},
  "packages": [
    {"credits": 500, "bonus": 50, "USD": 499, "RUB": 39900},
    {"credits": 1000, "bonus": 200, "USD": 999, "RUB": 79900},
    {"credits": 2000, "bonus": 500, "USD": 1999, "RUB": 159900},
    {"credits": 5000, "bonus": 2000, "USD": 4999, "RUB": 399900}
  ]
}
```

`MEDIA_PLANS_JSON` contains `subscriptions`, `photos` and `actions`. Copy all items from the current Railway plan variables, preserving their SKU, XTR/RUB prices, duration, labels and other fields. Add `amount_crd` using the following mapping. A product without a configured CRD price remains available through its existing payment methods, subject to its existing eligibility and settlement rules.

| Existing product | CRD |
|---|---:|
| Any photo SKU | 40 |
| `fast_scene_skip` | 120 |
| `video_unlock` | 160 |
| `scene_unlock` | 200 |
| `video_pass` | 400 |
| `video_pass.scene_unlock_upgrade.amount_crd` | 250 |
| Base, including an omitted `tier`, 14 days | 500 |
| Base, including an omitted `tier`, 30 days | 750 |
| Full, 30 days | 1500 |

`MEDIA_PROMOTIONS_JSON` is an object. Put the existing campaign array in `campaigns` and move the existing Full and Base → Full percentages into `discounts.full_percent` and `discounts.upgrade_percent`. Both continue to affect XTR/RUB. Set `discounts.upgrade_crd_percent` to `0` unless a separate CRD discount is approved. This value supports increments of 0.01 percentage point. A campaign price applies only to the currency for which the item specifies `promo_amount_xtr`, `promo_amount_rub` or `promo_amount_crd`. CRD promos require a regular CRD price and must be lower than it. The configured Full CRD and VideoPass Upgrade CRD amounts are already final regular prices.

### Generate the three values from the owner’s tariff configuration

Save only the existing commerce pricing variables referenced below as a local JSON object called `commerce-old.json`. The three plan values and the campaigns can be copied as Railway strings or as parsed JSON arrays. Run this offline. The command prints an object whose three values are strings ready to copy into Railway.

```bash
node --input-type=module - commerce-old.json <<'JS'
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const old=JSON.parse(readFileSync(process.argv[2],'utf8'));
const readArray=(key, fallback)=>{
  const raw=old[key];
  const value=raw==null?fallback:typeof raw==='string'?JSON.parse(raw):raw;
  assert.ok(Array.isArray(value),`${key} must be an array`);
  return value;
};
const prices={fast_scene_skip:120,video_unlock:160,scene_unlock:200,video_pass:400};
const plans={
  subscriptions:readArray('MEDIA_SUBSCRIPTION_PLANS_JSON').map(plan=>{
    const crd=plan.tier==='full'?(plan.days===30?1500:undefined):({14:500,30:750})[plan.days];
    return crd===undefined?plan:{...plan,amount_crd:crd};
  }),
  photos:readArray('MEDIA_PHOTO_PLANS_JSON').map(plan=>({...plan,amount_crd:40})),
  actions:readArray('MEDIA_ACTION_PLANS_JSON').map(plan=>{
    if(!Object.hasOwn(prices,plan.feature_key))return plan;
    if(plan.feature_key==='video_pass'){
      assert.ok(plan.scene_unlock_upgrade,'Copy the existing VideoPass upgrade pricing block before adding CRD');
      return {...plan,amount_crd:400,scene_unlock_upgrade:{...plan.scene_unlock_upgrade,amount_crd:250}};
    }
    return {...plan,amount_crd:prices[plan.feature_key]};
  }),
};
const packages={
  registration_reward:200,custom_min:100,custom_unit_minor:{USD:1,RUB:80},
  packages:[
    {credits:500,bonus:50,USD:499,RUB:39900},
    {credits:1000,bonus:200,USD:999,RUB:79900},
    {credits:2000,bonus:500,USD:1999,RUB:159900},
    {credits:5000,bonus:2000,USD:4999,RUB:399900},
  ],
};
if(old.WEB_CREDIT_TOPUP_MAX!=null){
  packages.max_base=Number(old.WEB_CREDIT_TOPUP_MAX);
  assert.ok(Number.isSafeInteger(packages.max_base)&&packages.max_base>=5000&&packages.max_base<=2147483647,
    'Previous cap conflicts with the packages or integer limits; check the Railway value');
}
const promotions={
  campaigns:readArray('MEDIA_PROMOTIONS_JSON',[]),
  discounts:{
    full_percent:Number(old.MEDIA_FULL_DISCOUNT_PERCENT??0),
    upgrade_percent:Number(old.MEDIA_UPGRADE_DISCOUNT_PERCENT??0),
    upgrade_crd_percent:0,
  },
};
for(const percent of Object.values(promotions.discounts))assert.ok(percent>=0&&percent<=100,'Invalid discount');
console.log(JSON.stringify({
  WEB_CREDIT_PACKAGES_JSON:JSON.stringify(packages),
  MEDIA_PLANS_JSON:JSON.stringify(plans),
  MEDIA_PROMOTIONS_JSON:JSON.stringify(promotions),
},null,2));
JS
```

Replace the following variables in the same Railway configuration change as the Gateway version. `MEDIA_PROMOTIONS_JSON` keeps its name and changes its shape.

- `MEDIA_SUBSCRIPTION_PLANS_JSON`, `MEDIA_PHOTO_PLANS_JSON`, `MEDIA_ACTION_PLANS_JSON`
- `MEDIA_FULL_DISCOUNT_PERCENT`, `MEDIA_UPGRADE_DISCOUNT_PERCENT`
- `WEB_CREDIT_REGISTRATION_REWARD`, `WEB_CREDIT_TOPUP_MIN`, `WEB_CREDIT_TOPUP_MAX`
- `WEB_CREDIT_USD_UNIT_MINOR`, `WEB_CREDIT_RUB_UNIT_MINOR`, `WEB_CREDIT_BONUS_PERCENT`, `WEB_CREDITS_PER_RUB`

Keep provider configuration, credentials, `WEB_CREDITS_ENABLED` and `WEB_CREDIT_TOPUP_PROVIDERS` managed separately. PaymentWings retains its existing sandbox-only activation gate. Retain recovery of saved receipts during rollout. The registration grant remains idempotent and old orders retain their stored amount and bonus.

## Web API handoff

Read the existing `GET /web/commerce/catalog` response. For each visible provider, `credit_topup.quotes[provider]` includes its currency, `unit_minor`, `minor_digits`, `custom_rounding` and the complete `packages` array. Each package contains `base_credits`, `bonus_credits`, `total_credits`, and `price` as decimal-string major units. When the custom input equals a package size, use that package’s exact quote. For other amounts in `min_base..max_base`, use the quoted custom tariff, zero bonus and integer arithmetic. `ceil_major` rounds RUB up to a whole ruble. `bonus_percent` is removed.

For an in-app product, `credit_price`, `credit_original_price`, and `credit_promo_key` describe the CRD price for the offered action. `credit_upgrade` describes the Base → Full CRD quote when eligible. `price`, `original_price`, `promo_key` and `upgrade` describe RUB. Check `settlement_methods` before offering either route. An unavailable CRD price is omitted.

Continue using the same purchase endpoint and `credit_topup` SKU. Send `topup_credits` as the base package quantity, with the shown `expected_price` and `expected_bonus_credits`. A stale confirmation yields `price_changed`. Refresh the offer and require another explicit confirmation. Use the original client ID for recovery of an already created order.
