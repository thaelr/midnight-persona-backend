export const creditPackageFixture = {
  registration_reward: 200,
  custom_min: 100,
  custom_unit_minor: {USD: 1, RUB: 80},
  packages: [
    {credits: 500, bonus: 50, USD: 499, RUB: 39900},
    {credits: 1000, bonus: 200, USD: 999, RUB: 79900},
    {credits: 2000, bonus: 500, USD: 1999, RUB: 159900},
    {credits: 5000, bonus: 2000, USD: 4999, RUB: 399900},
  ],
};

type PlanGroup = 'subscriptions'|'photos'|'actions';
export function setMediaPlanFixture(group:PlanGroup, plans:unknown[], defaultOnly=false) {
  const configured = JSON.parse(process.env.MEDIA_PLANS_JSON ?? '{}') as Partial<Record<PlanGroup,unknown[]>>;
  if (!defaultOnly || !configured[group]) process.env.MEDIA_PLANS_JSON=JSON.stringify({...configured,[group]:plans});
  process.env.WEB_CREDIT_PACKAGES_JSON ??= JSON.stringify(creditPackageFixture);
}

export function setMediaDiscountFixture(discount:'full_percent'|'upgrade_percent', value:number) {
  const configured = JSON.parse(process.env.MEDIA_PROMOTIONS_JSON ?? '{"campaigns":[]}');
  process.env.MEDIA_PROMOTIONS_JSON=JSON.stringify({...configured,discounts:{...configured.discounts,[discount]:value}});
}
