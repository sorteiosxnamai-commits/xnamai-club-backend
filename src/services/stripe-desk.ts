export type StripeDeskPlan = {
  id: string;
  code: string;
  name: string;
  monthlyPriceCents: number | null;
  stripePriceId?: string | null;
};

export type StripeDeskSource = {
  id: string;
  status: string;
  created?: number;
  start_date?: number;
  current_period_end?: number;
  current_period_start?: number;
  metadata?: { userId?: string | null; planId?: string | null } | null;
  customer?: string | {
    id?: string;
    email?: string | null;
    deleted?: boolean;
    metadata?: { userId?: string | null } | null;
  } | null;
  items?: {
    data?: Array<{
      quantity?: number | null;
      current_period_start?: number;
      current_period_end?: number;
      price?: { id?: string | null; nickname?: string | null; unit_amount?: number | null } | null;
    }>;
  } | null;
  default_payment_method?: string | {
    type?: string | null;
    card?: { brand?: string | null; last4?: string | null } | null;
  } | null;
};

export type StripeDeskPaymentMethod = {
  type: 'CREDIT_CARD' | 'PIX_RECURRING' | 'BOLETO';
  cardBrand: string | null;
  cardLastFour: string | null;
  provider: 'stripe';
};

type IndexedSubscription = {
  id: string;
  status: string;
  created: number;
  customerId: string;
  email: string;
  userIds: string[];
  planId: string;
  priceId: string;
  nickname: string;
  unitAmount: number | null;
  startedAt: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  renewed: boolean;
  renewedAt: string | null;
  paymentMethod: StripeDeskPaymentMethod | null;
  boleto: boolean;
};

export type StripeDeskMatch = {
  signed: true;
  boleto: boolean;
  paymentMethod: StripeDeskPaymentMethod | null;
  subscription: {
    id: string;
    status: string;
    startedAt: string | null;
    currentPeriodEnd: string | null;
    validUntil: string | null;
    active: boolean;
    renewed: boolean;
    renewedAt: string | null;
    plan: { id: string; code: string; name: string; monthlyPriceCents: number | null };
  };
};

export type StripeDeskIndex = {
  byCustomerId: Map<string, IndexedSubscription>;
  byEmail: Map<string, IndexedSubscription>;
  byUserId: Map<string, IndexedSubscription>;
};

const DAY_SECONDS = 24 * 60 * 60;
const RENEWED_AFTER_SECONDS = 20 * DAY_SECONDS;

function emailKey(value?: string | null) {
  const email = value?.trim().toLowerCase();
  return email && email.includes('@') ? email : '';
}

function unixIso(unix?: number) {
  if (!unix) return null;
  const date = new Date(unix * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function stripeCustomerDetails(subscription: StripeDeskSource) {
  const customer = subscription.customer;
  const record = customer && typeof customer !== 'string' && !customer.deleted ? customer : null;
  const customerId = typeof customer === 'string' ? customer : record?.id || customer?.id || '';
  const userIds = [subscription.metadata?.userId, record?.metadata?.userId]
    .filter((value): value is string => Boolean(value));
  return { customerId, email: emailKey(record?.email), userIds };
}

function paymentFrom(subscription: StripeDeskSource): IndexedSubscription['paymentMethod'] {
  const method = subscription.default_payment_method;
  if (!method || typeof method === 'string') return null;
  if (method.type === 'card') {
    return {
      type: 'CREDIT_CARD',
      cardBrand: method.card?.brand ?? null,
      cardLastFour: method.card?.last4 ?? null,
      provider: 'stripe',
    };
  }
  if (method.type === 'pix') {
    return { type: 'PIX_RECURRING', cardBrand: null, cardLastFour: null, provider: 'stripe' };
  }
  if (method.type === 'boleto') {
    return { type: 'BOLETO', cardBrand: null, cardLastFour: null, provider: 'stripe' };
  }
  return null;
}

function rank(status: string) {
  if (status === 'active' || status === 'trialing') return 4;
  if (status === 'past_due' || status === 'unpaid') return 3;
  if (status === 'canceled') return 2;
  return 1;
}

function prefer(current: IndexedSubscription, next: IndexedSubscription) {
  const byStatus = rank(next.status) - rank(current.status);
  if (byStatus) return byStatus > 0 ? next : current;
  return next.created >= current.created ? next : current;
}

function put(map: Map<string, IndexedSubscription>, key: string, subscription: IndexedSubscription) {
  if (!key) return;
  const current = map.get(key);
  map.set(key, current ? prefer(current, subscription) : subscription);
}

function indexOne(subscription: StripeDeskSource): IndexedSubscription | null {
  if (subscription.status === 'incomplete' || subscription.status === 'incomplete_expired') return null;
  const { customerId, email, userIds } = stripeCustomerDetails(subscription);
  if (!customerId && !email && userIds.length === 0) return null;
  const item = subscription.items?.data?.[0];
  const periodStartUnix = item?.current_period_start ?? subscription.current_period_start;
  const periodEndUnix = item?.current_period_end ?? subscription.current_period_end;
  const startedUnix = subscription.start_date || subscription.created;
  const renewed = Boolean(startedUnix && periodStartUnix && periodStartUnix - startedUnix >= RENEWED_AFTER_SECONDS);
  const amount = item?.price?.unit_amount;
  const quantity = item?.quantity ?? 1;
  const paymentMethod = paymentFrom(subscription);
  return {
    id: subscription.id,
    status: subscription.status,
    created: subscription.created ?? subscription.start_date ?? 0,
    customerId,
    email,
    userIds,
    planId: subscription.metadata?.planId || '',
    priceId: item?.price?.id || '',
    nickname: item?.price?.nickname || '',
    unitAmount: amount == null ? null : amount * quantity,
    startedAt: unixIso(startedUnix),
    periodStart: unixIso(periodStartUnix),
    periodEnd: unixIso(periodEndUnix),
    renewed,
    renewedAt: renewed ? unixIso(periodStartUnix) : null,
    paymentMethod,
    boleto: paymentMethod?.type === 'BOLETO',
  };
}

export function indexStripeSubscriptions(subscriptions: readonly StripeDeskSource[]): StripeDeskIndex {
  const index: StripeDeskIndex = {
    byCustomerId: new Map(),
    byEmail: new Map(),
    byUserId: new Map(),
  };
  for (const source of subscriptions) {
    const subscription = indexOne(source);
    if (!subscription) continue;
    put(index.byCustomerId, subscription.customerId, subscription);
    put(index.byEmail, subscription.email, subscription);
    for (const userId of subscription.userIds) put(index.byUserId, userId, subscription);
  }
  return index;
}

function viewStatus(status: string) {
  if (status === 'active' || status === 'trialing') return { status: 'ACTIVE', active: true };
  if (status === 'past_due' || status === 'unpaid') return { status: 'PAST_DUE', active: false };
  if (status === 'canceled' || status === 'incomplete_expired') return { status: 'CANCELLED', active: false };
  return { status: 'PENDING', active: false };
}

function planFrom(subscription: IndexedSubscription, plans: readonly StripeDeskPlan[]) {
  const byPrice = subscription.priceId
    ? plans.find((plan) => plan.stripePriceId && plan.stripePriceId === subscription.priceId)
    : undefined;
  const byId = subscription.planId ? plans.find((plan) => plan.id === subscription.planId) : undefined;
  const byAmount = subscription.unitAmount != null
    ? plans.find((plan) => plan.monthlyPriceCents === subscription.unitAmount)
    : undefined;
  const plan = byPrice || byId || byAmount;
  return {
    id: plan?.id ?? '',
    code: plan?.code ?? '',
    name: plan?.name || subscription.nickname || 'Assinatura',
    monthlyPriceCents: subscription.unitAmount ?? plan?.monthlyPriceCents ?? null,
  };
}

export function stripeDeskForMember(
  index: StripeDeskIndex,
  identity: { id?: string | null; email?: string | null; stripeCustomerId?: string | null },
  plans: readonly StripeDeskPlan[] = [],
): StripeDeskMatch | null {
  const subscription = (identity.stripeCustomerId ? index.byCustomerId.get(identity.stripeCustomerId) : undefined)
    || (emailKey(identity.email) ? index.byEmail.get(emailKey(identity.email)) : undefined)
    || (identity.id ? index.byUserId.get(identity.id) : undefined);
  if (!subscription) return null;
  const view = viewStatus(subscription.status);
  return {
    signed: true,
    boleto: subscription.boleto,
    paymentMethod: subscription.paymentMethod,
    subscription: {
      id: subscription.id,
      status: view.status,
      startedAt: subscription.startedAt,
      currentPeriodEnd: subscription.periodEnd,
      validUntil: subscription.periodEnd,
      active: view.active,
      renewed: subscription.renewed,
      renewedAt: subscription.renewedAt,
      plan: planFrom(subscription, plans),
    },
  };
}

type DeskMember = {
  boleto?: boolean;
  paymentMethod?: { type?: string | null } | null;
  subscription?: { active?: boolean; status?: string } | null;
};

export function applyStripeDesk<T extends DeskMember>(member: T, match: StripeDeskMatch | null): T {
  if (!match) return member;
  const local = member.subscription;
  const replace = !local || local.status === 'PENDING' || (!local.active && match.subscription.active);
  return {
    ...member,
    boleto: Boolean(member.boleto || match.boleto),
    paymentMethod: member.paymentMethod?.type ? member.paymentMethod : (match.paymentMethod ?? member.paymentMethod),
    subscription: replace ? match.subscription : local,
  };
}
