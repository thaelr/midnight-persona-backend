import test from "node:test";
import assert from "node:assert/strict";
import {creditPackageFixture} from "./support/commerceConfig.js";

const baselineSubscriptionPlans = [{
  sku: "sub_14",
  amount_xtr: 200,
  amount_rub: 199,
  days: 14,
  title: "14 days",
  description: "14 days",
  label: "14 days",
  button_text: "Subscribe",
}];

const baselinePhotoPlans = [{
  sku: "photo",
  amount_xtr: 10,
  amount_rub: 99,
  title: "Photo",
  description: "Photo",
  label: "Photo",
  button_text: "Pay",
}];

const baselineActionPlans = [{
  sku: "fast_skip",
  feature_key: "fast_scene_skip",
  amount_xtr: 10,
  amount_rub: 99,
  title: "Fast skip",
  description: "Fast skip",
  label: "Fast skip",
  button_text: "Pay",
}];

const baselinePlans = {subscriptions:baselineSubscriptionPlans,photos:baselinePhotoPlans,actions:baselineActionPlans};
const planConfig = (override:Partial<Record<keyof typeof baselinePlans,unknown[]>> = {}) => JSON.stringify({...baselinePlans,...override});
const campaignConfig = (campaigns:unknown[]) => JSON.stringify({campaigns});

const envKeys = [
  "DATABASE_URL",
  "DAILY_FREE_LIMITS_JSON",
  "TURN_LIMIT",
  "BUSINESS_TIME_ZONE",
  "WEB_PUBLIC_ORIGIN",
  "INTERNAL_API_KEY",
  "PUBLIC_OFFER_URL",
  "TG_BOT_TOKEN",
  "TELEGRAM_API_BASE_URL",
  "TELEGRAM_CHARACTER_GALLERY_ORDER_JSON",
  "TELEGRAM_CHARACTER_VOTE_URL",
  "MEDIA_PLANS_JSON",
  "WEB_CREDIT_PACKAGES_JSON",
  "MEDIA_PROMOTIONS_JSON",
  "MAINTENANCE_MODE",
  "MAINTENANCE_TEXT",
  "MAINTENANCE_ALLOWED_USER_IDS_JSON",
] as const;

let importId = 0;

async function importConfigWith(overrides: Record<string, string>) {
  const previous = new Map<string, string | undefined>();
  for (const key of envKeys) {
    previous.set(key, process.env[key]);
  }

  process.env.DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/postgres";
  process.env.INTERNAL_API_KEY = "test-internal-key";
  process.env.PUBLIC_OFFER_URL = "https://offer.example/terms";
  process.env.TG_BOT_TOKEN = "test-telegram-bot-token";
  process.env.TELEGRAM_CHARACTER_GALLERY_ORDER_JSON = "[1,2,3,4]";
  process.env.TELEGRAM_CHARACTER_VOTE_URL = "https://example.com/vote";
  process.env.MEDIA_PLANS_JSON = planConfig();
  process.env.WEB_CREDIT_PACKAGES_JSON = JSON.stringify(creditPackageFixture);
  process.env.MEDIA_PROMOTIONS_JSON = campaignConfig([]);

  for (const [key, value] of Object.entries(overrides)) {
    process.env[key] = value;
  }

  try {
    importId += 1;
    return (await import(`../src/config.js?config-test=${importId}`)).config;
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test('combined daily limits take precedence over legacy TURN_LIMIT and require Moscow calendar days',async()=>{
  const legacy=await importConfigWith({TURN_LIMIT:'11'});
  assert.deepEqual(legacy.DAILY_FREE_LIMITS_JSON,{messages:11,photos:3});
  const modern=await importConfigWith({TURN_LIMIT:'ignored',DAILY_FREE_LIMITS_JSON:'{"messages":9,"photos":1}'});
  assert.deepEqual(modern.DAILY_FREE_LIMITS_JSON,{messages:9,photos:1});
  const expanded=await importConfigWith({DAILY_FREE_LIMITS_JSON:'{"messages":10,"registered_messages":20,"photos":3}'});
  assert.equal(expanded.DAILY_FREE_LIMITS_JSON.registered_messages,20);
  for (const registered_messages of [0,9,10.5]) {
    await assert.rejects(importConfigWith({DAILY_FREE_LIMITS_JSON:JSON.stringify({messages:10,registered_messages,photos:3})}));
  }
  for(const raw of ['{"messages":0,"photos":1}','{"messages":2,"photos":1.5}','{"photos":2}'])
    await assert.rejects(importConfigWith({DAILY_FREE_LIMITS_JSON:raw}));
  await assert.rejects(importConfigWith({BUSINESS_TIME_ZONE:'UTC'}));
});

test("Telegram API base defaults to the Cloudflare proxy and rejects public HTTP", async () => {
  const defaults = await importConfigWith({});
  assert.equal(
    defaults.TELEGRAM_API_BASE_URL,
    "https://midnight-telegram-proxy.shenko-nik.workers.dev",
  );

  const normalized = await importConfigWith({
    TELEGRAM_API_BASE_URL: "https://telegram-proxy.example///",
  });
  assert.equal(normalized.TELEGRAM_API_BASE_URL, "https://telegram-proxy.example");

  const localMock = await importConfigWith({
    TELEGRAM_API_BASE_URL: "http://telegram-mock:8080/",
  });
  assert.equal(localMock.TELEGRAM_API_BASE_URL, "http://telegram-mock:8080");

  await assert.rejects(
    importConfigWith({ TELEGRAM_API_BASE_URL: "http://telegram.example.com" }),
    /TELEGRAM_API_BASE_URL requires HTTPS/u,
  );
});

test('Telegram handoff accepts only an explicitly configured HTTPS origin',async()=>{
  assert.equal((await importConfigWith({WEB_PUBLIC_ORIGIN:'https://web.example'})).WEB_PUBLIC_ORIGIN,'https://web.example');
  for (const value of ['http://web.example','https://member@web.example','https://web.example/path','https://web.example?override=x','https://web.example/#chat']) {
    await assert.rejects(importConfigWith({WEB_PUBLIC_ORIGIN:value}));
  }
});

test("money JSON config rejects unknown fields and numeric strings", async () => {
  await assert.rejects(
    importConfigWith({
      MEDIA_PLANS_JSON: planConfig({subscriptions:[{
        ...baselineSubscriptionPlans[0],
        ammount_xtr: 300,
      }]}),
    }),
    /Invalid JSON config/u,
  );

  await assert.rejects(
    importConfigWith({
      MEDIA_PLANS_JSON: planConfig({photos:[{
        ...baselinePhotoPlans[0],
        amount_xtr: "10",
      }]}),
    }),
    /Invalid JSON config/u,
  );
});

test("money JSON config rejects duplicate ids and overlapping promotions", async () => {
  const cases: Array<Record<string, string>> = [
    {
      MEDIA_PLANS_JSON: planConfig({subscriptions:[
        baselineSubscriptionPlans[0],
        { ...baselineSubscriptionPlans[0], title: "Duplicate" },
      ]}),
    },
    {
      MEDIA_PLANS_JSON: planConfig({actions:[
        baselineActionPlans[0],
        { ...baselineActionPlans[0], sku: "other_action" },
      ]}),
    },
    {
      MEDIA_PROMOTIONS_JSON: campaignConfig([{
        promo_key: "promo",
        starts_at: "2026-01-01T00:00:00Z",
        ends_at: "2026-01-02T00:00:00Z",
        items: [
          { sku: "sub_14", promo_amount_xtr: 100, promo_amount_rub: 99 },
          { sku: "sub_14", promo_amount_xtr: 100, promo_amount_rub: 99 },
        ],
      }]),
    },
    {
      MEDIA_PROMOTIONS_JSON: campaignConfig([
        {
          promo_key: "promo_a",
          starts_at: "2026-01-01T00:00:00Z",
          ends_at: "2026-01-02T00:00:00Z",
          items: [{ sku: "sub_14", promo_amount_xtr: 100, promo_amount_rub: 99 }],
        },
        {
          promo_key: "promo_b",
          starts_at: "2026-01-02T00:00:00Z",
          ends_at: "2026-01-03T00:00:00Z",
          items: [{ sku: "sub_14", promo_amount_xtr: 100, promo_amount_rub: 99 }],
        },
      ]),
    },
  ];

  for (const configCase of cases) {
    await assert.rejects(importConfigWith(configCase), /Invalid JSON config/u);
  }
});

test("character gallery runtime config validates order ids and vote URL", async () => {
  for (const order of [[1, 1], [0], [1.5]]) {
    await assert.rejects(
      importConfigWith({
        TELEGRAM_CHARACTER_GALLERY_ORDER_JSON: JSON.stringify(order),
      }),
      /Invalid JSON config/u,
    );
  }

  await assert.rejects(
    importConfigWith({ TELEGRAM_CHARACTER_VOTE_URL: "not-a-url" }),
    /Invalid url/u,
  );
});

test("maintenance whitelist accepts only positive numeric Telegram user ids", async () => {
  await importConfigWith({
    MAINTENANCE_MODE: "true",
    MAINTENANCE_ALLOWED_USER_IDS_JSON: "[123,456]",
  });

  for (const invalid of ["{}", "[0]", "[-1]", "[1.5]", "[9007199254740992]", '["123"]']) {
    await assert.rejects(
      importConfigWith({ MAINTENANCE_ALLOWED_USER_IDS_JSON: invalid }),
      /Invalid JSON config/u,
    );
  }

  await assert.rejects(
    importConfigWith({ MAINTENANCE_MODE: "enabled" }),
    /Invalid enum value/u,
  );
});

test("scene unlock upgrade is a strict video_pass-only price block", async () => {
  const block={amount_xtr:101,amount_rub:214,discount_percent:99};
  const check=(feature_key:string,scene_unlock_upgrade:unknown)=>importConfigWith({
    MEDIA_PLANS_JSON: planConfig({actions:[{...baselineActionPlans[0],feature_key,scene_unlock_upgrade}]}),
  });
  await check("video_pass",block);
  for(const bad of [{...block,amount_xtr:0},{...block,amount_rub:0.5},{...block,discount_percent:100},{...block,extra:1}]){
    await assert.rejects(check("video_pass",bad));
  }
  await assert.rejects(check("scene_unlock",block));
});

test('consolidated config validates package limits, global SKUs and independent promotions', async () => {
  const campaigns = [{
    promo_key:'sale',starts_at:'2026-12-20T00:00:00Z',ends_at:'2027-01-01T00:00:00Z',
    items:[{sku:'sub_14',promo_amount_crd:300},{sku:'photo',promo_amount_xtr:5},{sku:'fast_skip',promo_amount_rub:70}],
  }];
  const plans=planConfig({subscriptions:[{...baselineSubscriptionPlans[0],amount_crd:500}]});
  const valid=await importConfigWith({MEDIA_PLANS_JSON:plans,MEDIA_PROMOTIONS_JSON:JSON.stringify({
    campaigns,discounts:{full_percent:17,upgrade_percent:13,upgrade_crd_percent:5},
  })});
  assert.equal(valid.webCredits.registrationReward,200);
  assert.equal(valid.MEDIA_SUBSCRIPTION_PLANS_JSON[0].amount_crd,500);
  assert.equal(valid.MEDIA_FULL_DISCOUNT_PERCENT,17);
  assert.equal(valid.mediaUpgradeCreditDiscountPercent,5);
  assert.equal(valid.MEDIA_PROMOTIONS_JSON[0].items[0].promo_amount_xtr,undefined);

  await assert.rejects(importConfigWith({MEDIA_PLANS_JSON:planConfig({photos:[{...baselinePhotoPlans[0],sku:'SUB_14'}]})}));
  for(const amount of ['40',0,1.5,2147483648]){
    await assert.rejects(importConfigWith({MEDIA_PLANS_JSON:planConfig({photos:[{...baselinePhotoPlans[0],amount_crd:amount}]})}));
  }
  for(const item of [{sku:'credit_topup',promo_amount_xtr:1},{sku:'sub_14'},{sku:'sub_14',promo_amount_crd:500}]){
    await assert.rejects(importConfigWith({MEDIA_PLANS_JSON:plans,MEDIA_PROMOTIONS_JSON:campaignConfig([{...campaigns[0],items:[item]}])}));
  }
  const [pack]=creditPackageFixture.packages;
  for(const config of [
    {...creditPackageFixture,custom_unit_minor:{USD:1,RUB:0}},
    {...creditPackageFixture,custom_min:5001},
    {...creditPackageFixture,packages:[pack,pack]},
    {...creditPackageFixture,packages:[{...pack,bonus:2147483647}]},
    {...creditPackageFixture,packages:[{...pack,RUB:39901}]},
  ]){
    await assert.rejects(importConfigWith({WEB_CREDIT_PACKAGES_JSON:JSON.stringify(config)}));
  }
  await assert.rejects(importConfigWith({WEB_CREDIT_PACKAGES_JSON:'invalid'}),/Invalid JSON config/u);
});
