import {setMediaPlanFixture} from './support/commerceConfig.js';
import test from "node:test";
import assert from "node:assert/strict";
import { installTestEnv } from "./testEnv.js";

process.env.NODE_ENV = "test";
installTestEnv();
const plan = { sku: "subscription", amount_xtr: 200, amount_rub: 1000, title: "Plan", description: "Public description", label: "Plan", button_text: "Buy" };
setMediaPlanFixture('subscriptions',[{ ...plan, days: 14 }]);
setMediaPlanFixture('photos',[{ ...plan, sku: "photo", amount_xtr: 10, amount_rub: 100 }]);
setMediaPlanFixture('actions',[{ ...plan, sku: "unlock", feature_key: "scene_unlock", amount_xtr: 80, amount_rub: 400 }]);
const { config } = await import("../src/config.js");
const { MediaCommerceDecisionService } = await import("../src/application/mediaCommerceDecision.js");
const { WebCommerceService } = await import("../src/web/commerce.js");
const { resolveSubscriptionPlans, resolvePhotoPlanBySku, resolveActionPlanByFeatureKey } = await import("../src/modules/products/plans.js");
type Repository = ConstructorParameters<typeof MediaCommerceDecisionService>[0];

function strictService(calls: string[], assignment?: unknown) {
  const repository = new Proxy({}, { get(_target, property) {
    if (property === "loadSceneAccessStatus") return async () => { calls.push(String(property)); return null; };
    if (property === "loadAbTestAssignment") return async () => { calls.push(String(property)); return assignment; };
    return () => { throw new Error(`Unexpected persistence action: ${String(property)}`); };
  } }) as Repository;
  return new MediaCommerceDecisionService(repository, { async createStarsInvoice() { throw new Error("Unexpected Stars side effect"); } }, { async createPayment() { throw new Error("Unexpected SBP side effect"); } });
}

test("Web catalog returns base CRD reference prices without a chat during a promotion", async (t) => {
  t.mock.timers.enable({apis:["Date"],now:Date.UTC(2026,9,25)});
  const {MEDIA_PHOTO_PLANS_JSON,MEDIA_ACTION_PLANS_JSON,MEDIA_PROMOTIONS_JSON}=config;
  const creditsEnabled=config.webCredits.enabled;
  t.after(()=>{
    Object.assign(config,{MEDIA_PHOTO_PLANS_JSON,MEDIA_ACTION_PLANS_JSON,MEDIA_PROMOTIONS_JSON});
    config.webCredits.enabled=creditsEnabled;
  });
  config.webCredits.enabled=true;
  config.MEDIA_PHOTO_PLANS_JSON=[{...plan,sku:"payment_media_1",amount_crd:40}];
  config.MEDIA_ACTION_PLANS_JSON=[
    {...plan,sku:"skip",feature_key:"fast_scene_skip",amount_crd:120},
    {...plan,sku:"video",feature_key:"video_unlock",amount_crd:160},
    {...plan,sku:"unlock",feature_key:"scene_unlock",amount_crd:250},
    {...plan,sku:"pass",feature_key:"video_pass",amount_crd:400},
  ];
  config.MEDIA_PROMOTIONS_JSON=[{promo_key:"promotion",starts_at:"2026-10-24T00:00:00Z",ends_at:"2026-10-26T00:00:00Z",
    items:[{sku:"payment_media_1",promo_amount_crd:15},{sku:"unlock",promo_amount_crd:100}]}];
  const calls:string[]=[];
  type Args=ConstructorParameters<typeof WebCommerceService>;
  const service=new WebCommerceService(
    {getEntitlements:async()=>({})} as unknown as Args[0],
    {list:()=>[]} as unknown as Args[1],
    strictService(calls),
    {} as Args[3],
  );
  const catalog=await service.catalog("account");
  const reference={photo_unlock:40,fast_scene_skip:120,video_unlock:160,scene_unlock:250,video_pass:400};
  assert.deepEqual(catalog.credit_price_reference,reference);
  assert.equal(catalog.pricing_requires_chat,true);
  const photo=catalog.products.find(product=>product.kind==="photo"&&product.sku==="payment_media_1");
  const unlock=catalog.products.find(product=>product.kind==="feature"&&product.sku==="unlock");
  assert.ok(photo?.kind==="photo"&&unlock?.kind==="feature");
  assert.equal(photo.credit_price,15);
  assert.equal(unlock.credit_price,100);
  assert.ok(!catalog.products.some(product=>product.sku==="pass"||product.sku==="skip"));
  assert.deepEqual(calls,[]);
  config.MEDIA_PROMOTIONS_JSON=[];
  assert.deepEqual((await service.catalog("account")).credit_price_reference,reference);
  config.MEDIA_PHOTO_PLANS_JSON=[];
  delete config.MEDIA_ACTION_PLANS_JSON[0]!.amount_crd;
  assert.deepEqual((await service.catalog("account")).credit_price_reference,{...reference,photo_unlock:null,fast_scene_skip:null});
  config.webCredits.enabled=false;
  assert.ok(!("credit_price_reference" in await service.catalog("account")));
});

test("Web plans reuse the same effective promotions as existing Commerce without creating invoices", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 9, 25) });
  const oldPromotions = config.MEDIA_PROMOTIONS_JSON, oldExperiments = config.EXPERIMENTS;
  t.after(() => { config.MEDIA_PROMOTIONS_JSON = oldPromotions; config.EXPERIMENTS = oldExperiments; });
  config.EXPERIMENTS = [];
  config.MEDIA_PROMOTIONS_JSON = [{ promo_key: "promotion", starts_at: "2026-10-24T00:00:00Z", ends_at: "2026-10-26T00:00:00Z", items: [{ sku: "subscription", promo_amount_xtr: 140, promo_amount_rub: 700 }, { sku: "photo", promo_amount_xtr: 7, promo_amount_rub: 70 }, { sku: "unlock", promo_amount_xtr: 56, promo_amount_rub: 280 }] }];
  const calls: string[] = [];
  const plans = await strictService(calls).webProductPlans(null);
  assert.deepEqual(plans.map((item) => [item.sku, item.amount_xtr, item.amount_rub, item.original_amount_rub, item.promo_key]), [
    ["subscription", 140, 700, 1000, "promotion"], ["photo", 7, 70, 100, "promotion"], ["unlock", 56, 280, 400, "promotion"],
  ]);
  const legacy = [resolveSubscriptionPlans()[0]!, resolvePhotoPlanBySku("photo")!, resolveActionPlanByFeatureKey("scene_unlock")!];
  assert.deepEqual(plans.map((p) => p.amount_rub), legacy.map((p) => p.amount_rub));
  assert.deepEqual(calls, []);
});

test("Web account experiment overrides follow shared promotion precedence and hide disabled products", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 9, 25) });
  const oldPromotions = config.MEDIA_PROMOTIONS_JSON, oldExperiments = config.EXPERIMENTS;
  t.after(() => { config.MEDIA_PROMOTIONS_JSON = oldPromotions; config.EXPERIMENTS = oldExperiments; });
  config.MEDIA_PROMOTIONS_JSON = [{ promo_key: "promotion", starts_at: "2026-10-24T00:00:00Z", ends_at: "2026-10-26T00:00:00Z", items: [{ sku: "subscription", promo_amount_xtr: 140, promo_amount_rub: 700 }] }];
  config.EXPERIMENTS = [{ key: "subscription_offer", assignment_key: "subscription_offer|2026-10-24T00:00:00Z", version: "test-v1", starts_at: "2026-10-24T00:00:00Z", ends_at: "2026-10-26T00:00:00Z", distribution: { B: 100 }, variants: { B: { plans: [{ sku: "subscription", amount_xtr: 150, amount_rub: 750, days: 20 }], scene_unlock: { enabled: false } } } }];
  const calls: string[] = [];
  const plans = await strictService(calls, { variant: "B", assigned_at: "2026-10-24T00:00:00Z" }).webProductPlans(8000000000000001);
  assert.equal(plans.find((p) => p.sku === "subscription")?.amount_rub, 750);
  assert.equal(plans.find((p) => p.sku === "subscription")?.subscription_days, 20);
  assert.equal(plans.some((p) => p.sku === "unlock"), false);
  assert.deepEqual(calls, ["loadAbTestAssignment","loadSceneAccessStatus"]);
});

test("package prices and credits are exact per provider; custom top-up rounds only RUB", async (t) => {
  const {topupCatalog,topupQuote,invoiceAmount}=await import("../src/modules/products/creditPricing.js");
  const settings=config.webCredits;
  const previous=settings.topupProviders;
  settings.topupProviders=['sbp','nowpayments','paymentwings'];
  t.after(()=>{settings.topupProviders=previous;});
  const {quotes}=topupCatalog([...settings.topupProviders]);
  const packages=quotes.nowpayments!.packages;
  assert.deepEqual(packages.map(pack=>[pack.base_credits,pack.bonus_credits,pack.total_credits,pack.price.amount]),[
    [500,50,550,'4.99'],[1000,200,1200,'9.99'],[2000,500,2500,'19.99'],[5000,2000,7000,'49.99'],
  ]);
  assert.deepEqual(quotes.sbp!.packages.map(pack=>pack.price.amount),['399','799','1599','3999']);
  assert.equal(quotes.nowpayments!.currency,'USD');
  assert.ok(packages.every(pack=>pack.price.currency==='USD'));
  assert.deepEqual(quotes.paymentwings!.packages,packages);
  for(const provider of settings.topupProviders) {
    for(const pack of quotes[provider]!.packages) {
      const order=topupQuote(pack.base_credits,provider,[...settings.topupProviders],'package');
      assert.deepEqual([order.amount,order.currency,order.payload?.bonus_credits],[pack.price.amount,pack.price.currency,pack.bonus_credits]);
      assert.equal(invoiceAmount(order), provider==='sbp'?pack.price.amount:pack.price.amount.replace('.',''));
    }
  }
  for(const [base,provider,amount] of [[100,'sbp','80'],[101,'sbp','81'],[101,'nowpayments','1.01'],[499,'paymentwings','4.99']] as const) {
    const quote=topupQuote(base,provider,[provider]);
    assert.equal(quote.amount,amount);
    assert.equal(quote.payload?.bonus_credits,0);
  }
  assert.equal(topupQuote(500,'nowpayments',['nowpayments']).currency,'USD');
  for (const [provider,currency,amount,credits] of [
    ['sbp','RUB','99',124],['nowpayments','USD','1.99',199],['paymentwings','USD','4.99',499],['paymentwings','USD','5',500],
  ] as const) {
    const quote=topupQuote(undefined,provider,[provider],'custom',{amount,currency});
    assert.equal(Number(quote.amount),Number(amount));
    assert.equal(quote.currency,currency);
    assert.deepEqual([quote.payload?.base_credits,quote.payload?.bonus_credits],[credits,0]);
  }
  assert.throws(()=>topupQuote(undefined,'sbp',['sbp'],'custom',{amount:'99.50',currency:'RUB'}),{code:'invalid_topup_amount'});
  assert.throws(()=>topupQuote(undefined,'nowpayments',['nowpayments'],'custom',{amount:'1.98',currency:'USD'}),{code:'invalid_topup_amount'});
  assert.throws(()=>topupQuote(99,'sbp',['sbp']),{code:'invalid_topup_quantity'});
});

test("currency-specific promotions expire independently of base prices and top-ups", async () => {
  const {applyPromotionToPlan,calculateFullUpgrade}=await import("../src/modules/products/plans.js");
  const {applySubscriptionPlanOverrides,applySceneUnlockOverride}=await import("../src/modules/products/planOverrides.js");
  const {topupQuote}=await import("../src/modules/products/creditPricing.js");
  const priorProviders=config.webCredits.topupProviders;
  config.webCredits.topupProviders=['sbp'];
  const nominal={...plan,amount_crd:500};
  const start='2026-12-20T00:00:00Z',end='2027-01-01T00:00:00Z';
  const campaign={promo_key:'sale',starts_at:start,ends_at:end};
  const oldPromos=config.MEDIA_PROMOTIONS_JSON;
  try {
    for (const [item,expected] of [
      [{promo_amount_xtr:100},[100,1000,500,'sale',null,null]],
      [{promo_amount_crd:300},[200,1000,300,null,null,'sale']],
      [{promo_amount_xtr:100,promo_amount_rub:800,promo_amount_crd:300},[100,800,300,'sale','sale','sale']],
    ] as const){
      const campaignList=[{...campaign,items:[{sku:plan.sku,...item}]}];
      const topup=topupQuote(500,'sbp',['sbp']);
      config.MEDIA_PROMOTIONS_JSON=campaignList;
      assert.deepEqual(topupQuote(500,'sbp',['sbp']),topup);
      const price=applyPromotionToPlan(nominal,campaignList,Date.parse(end));
      assert.deepEqual([price.amount_xtr,price.amount_rub,price.amount_crd,price.promo_key,price.promo_key_rub,price.promo_key_crd],expected);
      assert.equal(price.original_amount_crd,500);
      assert.equal(applyPromotionToPlan(nominal,campaignList,Date.parse(end)+1).amount_crd,500);
    }
  } finally {
    config.MEDIA_PROMOTIONS_JSON=oldPromos;
    config.webCredits.topupProviders=priorProviders;
  }
  const [overridden]=applySubscriptionPlanOverrides([nominal],{plans:[{sku:nominal.sku,amount_rub:900}]});
  assert.equal(overridden?.amount_crd,500);
  const scene=applySceneUnlockOverride(nominal,{scene_unlock:{amount_crd:190}});
  assert.deepEqual([scene?.amount_xtr,scene?.amount_rub,scene?.amount_crd],[200,1000,190]);
  const full={amount_xtr:300,amount_rub:1800,amount_crd:1500};
  assert.equal(calculateFullUpgrade(full,nominal,25).amount_crd,1009);
  assert.equal(calculateFullUpgrade(full,nominal,25,25).amount_crd,759);
});

test("VideoPass and its scene upgrade apply independent CRD promotions", async (t) => {
  const {resolveVideoPassPlan}=await import("../src/modules/products/plans.js");
  t.mock.timers.enable({apis:["Date"],now:Date.UTC(2026,11,6)});
  const oldActions=config.MEDIA_ACTION_PLANS_JSON,oldPromos=config.MEDIA_PROMOTIONS_JSON;
  t.after(()=>{config.MEDIA_ACTION_PLANS_JSON=oldActions;config.MEDIA_PROMOTIONS_JSON=oldPromos;});
  config.MEDIA_ACTION_PLANS_JSON=[...oldActions,{...plan,sku:'video_pass',feature_key:'video_pass',amount_crd:400,
    scene_unlock_upgrade:{amount_xtr:100,amount_rub:600,amount_crd:250,discount_percent:25}}];
  const active={starts_at:'2026-12-05T00:00:00Z',ends_at:'2026-12-07T00:00:00Z'};
  config.MEDIA_PROMOTIONS_JSON=[
    {...active,promo_key:'pass_offer',items:[{sku:'video_pass',promo_amount_crd:320}]},
    {...active,promo_key:'upgrade_offer',items:[{sku:'video_pass',scene_unlock_upgrade:{promo_amount_crd:220}}]},
  ];
  const pass=resolveVideoPassPlan(null)!,upgrade=resolveVideoPassPlan('already-paid')!;
  assert.deepEqual([pass.amount_crd,pass.original_amount_crd,pass.promo_key_crd],[320,400,'pass_offer']);
  assert.deepEqual([upgrade.amount_crd,upgrade.original_amount_crd,upgrade.promo_key_crd],[220,250,'upgrade_offer']);
  assert.deepEqual([upgrade.amount_xtr,upgrade.amount_rub],[75,450]);
});
