import { Router } from 'express';
import { AppDataSource } from '../config/data-source';
import { LAUNCH_CASHBACK_CUTOFF } from '../config/business-rules';
import { Plan } from '../entities/Plan';
import { User, UserRole } from '../entities/User';
import { SubscriptionStatus } from '../entities/Subscription';
import { Invoice, InvoiceStatus } from '../entities/Invoice';
import { PaymentMethod, PaymentMethodType } from '../entities/PaymentMethod';
import { boletoCustomerIds } from '../services/boleto-customers';
import { audit } from '../services/audit';
import { cacheDel, cacheGet, cacheSet } from '../services/cache';
import { membershipAccess, pickPrimarySubscription } from '../services/membership-access';
import { loadAsaasSnapshot } from '../services/asaas-billing';
import { asaasDeskForMember, attachAsaasDesk, indexAsaasCustomers, type AsaasDeskIndex } from '../services/asaas-desk';
import { reconcileTironiTechPixLinks } from '../services/asaas-pix';
import { reconcilePaidPixSessions, repairPaidThroughSubscriptions, syncRecentStripeSubscriptions, syncRecentStripeSubscriptionsInBackground } from '../services/stripe-billing';
import { loadStripeSubscriptions } from '../services/stripe-mrr';
import { applyStripeDesk, indexStripeSubscriptions, stripeDeskForMember, type StripeDeskIndex, type StripeDeskSource } from '../services/stripe-desk';

const MEMBERS_CACHE_KEY = 'atendimento:members:v13';
const MEMBERS_CACHE_TTL = 5 * 60;
const DESK_REFRESH_INTERVAL_MS = 60_000;
const REFRESH_SYNC_BUDGET_MS = 4000;

type MembersCache = { joined: unknown[]; unsigned: unknown[] };

let cacheGeneration = 0;
let deskRefreshRunning = false;
let deskRefreshAt = 0;

export const atendimentoRouter = Router();

const JOINED_STATUSES = new Set<SubscriptionStatus>([
  SubscriptionStatus.ACTIVE,
  SubscriptionStatus.PAYMENT_FAILED,
  SubscriptionStatus.PAST_DUE,
  SubscriptionStatus.SUSPENDED,
  SubscriptionStatus.CANCELLED,
]);

function hasJoined(user: User) {
  return (user.subscriptions ?? []).length > 0;
}

function hasSigned(user: User) {
  return (user.subscriptions ?? []).some(
    (subscription) => JOINED_STATUSES.has(subscription.status) || Boolean(subscription.startedAt),
  );
}

function launchSubscription(user: User) {
  return (user.subscriptions ?? [])
    .filter((subscription) => subscription.plan?.code === 'LAUNCH')
    .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))[0];
}

function latestSubscription(user: User) {
  return pickPrimarySubscription(user.subscriptions ?? []);
}

async function findByIds<T>(ids: string[], load: (chunk: string[]) => Promise<T[]>) {
  if (ids.length === 0) return [];
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += 400) chunks.push(ids.slice(index, index + 400));
  const rows = await Promise.all(chunks.map((chunk) => load(chunk)));
  return rows.flat();
}

function rawValue(row: Record<string, unknown>, name: string) {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(row)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

function asFlag(value: unknown) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function asDate(value: unknown) {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return null;
}

function latestPaymentMethod(user: User) {
  return [...(user.paymentMethods ?? [])].sort(
    (a, b) => Number(b.active) - Number(a.active) || +new Date(b.createdAt) - +new Date(a.createdAt),
  )[0];
}

function isBoletoCustomer(user: User, boletoIds: Set<string>) {
  if ((user.paymentMethods ?? []).some((method) => method.type === PaymentMethodType.BOLETO)) return true;
  const customerId = user.stripeCustomerId || latestSubscription(user)?.gatewayCustomerId;
  return Boolean(customerId && boletoIds.has(customerId));
}

function memberIdentity(user: User) {
  return { email: user.email, document: user.document, name: user.name, companyName: user.companyName };
}

function withAsaasDesk<T extends ReturnType<typeof serializeMember>>(member: T, index: AsaasDeskIndex | null, user: User) {
  if (!index) return { ...member, asaas: null };
  return attachAsaasDesk(member, asaasDeskForMember(index, memberIdentity(user)));
}

function serializeMember(user: User, boletoIds: Set<string>) {
  const latest = latestSubscription(user);
  const access = membershipAccess(latest, latest?.invoices ?? []);
  const paymentMethod = latestPaymentMethod(user);
  const launch = launchSubscription(user);
  const launchJoined = Boolean(launch && (JOINED_STATUSES.has(launch.status) || launch.startedAt));
  const grandfathered = Boolean(
    user.launchCashbackEligibleAt
      || (launchJoined && launch && launch.createdAt < LAUNCH_CASHBACK_CUTOFF),
  );
  const used = Boolean(user.launchCashbackUsedAt);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    companyName: user.companyName ?? null,
    document: user.document ?? null,
    city: user.city ?? null,
    state: user.state ?? null,
    phone: user.phone ?? null,
    createdAt: user.createdAt,
    boleto: isBoletoCustomer(user, boletoIds),
    subscription: latest
      ? {
          id: latest.id,
          status: latest.status,
          startedAt: latest.startedAt,
          currentPeriodEnd: latest.currentPeriodEnd,
          validUntil: access.validUntil,
          active: access.active,
          renewed: access.renewed,
          renewedAt: access.renewedAt,
          plan: latest.plan
            ? {
                id: latest.plan.id,
                code: latest.plan.code,
                name: latest.plan.name,
                monthlyPriceCents: latest.plan.monthlyPriceCents,
              }
            : null,
        }
      : null,
    paymentMethod: paymentMethod
      ? {
          type: paymentMethod.type,
          cardBrand: paymentMethod.cardBrand ?? null,
          cardLastFour: paymentMethod.cardLastFour ?? null,
        }
      : null,
    cashback: {
      eligible: grandfathered,
      amountCents: grandfathered ? 14997 : 0,
      used,
      usedAt: user.launchCashbackUsedAt,
    },
  };
}

async function attachPaidInvoices(users: User[]) {
  const subscriptionIds = users.flatMap((user) => (user.subscriptions ?? []).map((subscription) => subscription.id));
  if (subscriptionIds.length === 0) return;
  const invoices = await findByIds(subscriptionIds, (ids) => AppDataSource.getRepository(Invoice)
    .createQueryBuilder('invoice')
    .innerJoin('invoice.subscription', 'subscription')
    .select('subscription.id', 'subscriptionId')
    .addSelect('invoice.status', 'status')
    .addSelect('invoice.paidAt', 'paidAt')
    .addSelect('invoice.createdAt', 'createdAt')
    .where('invoice.status = :status', { status: InvoiceStatus.PAID })
    .andWhere('subscription.id IN (:...ids)', { ids })
    .getRawMany());
  const bySubscription = new Map(
    users.flatMap((user) => (user.subscriptions ?? []).map((subscription) => [subscription.id, subscription] as const)),
  );
  for (const invoice of invoices) {
    const row = invoice as Record<string, unknown>;
    const subscriptionId = rawValue(row, 'subscriptionId');
    const subscription = typeof subscriptionId === 'string' ? bySubscription.get(subscriptionId) : undefined;
    if (!subscription) continue;
    const createdAt = asDate(rawValue(row, 'createdAt')) ?? new Date(0);
    subscription.invoices.push({
      status: String(rawValue(row, 'status') ?? InvoiceStatus.PAID) as InvoiceStatus,
      paidAt: asDate(rawValue(row, 'paidAt')),
      createdAt,
    } as Invoice);
  }
}

async function attachPaymentMethods(users: User[]) {
  const userIds = users.map((user) => user.id);
  if (userIds.length === 0) return;
  const methods = await findByIds(userIds, (ids) => AppDataSource.getRepository(PaymentMethod)
    .createQueryBuilder('method')
    .innerJoin('method.user', 'owner')
    .select('owner.id', 'userId')
    .addSelect('method.type', 'type')
    .addSelect('method.cardBrand', 'cardBrand')
    .addSelect('method.cardLastFour', 'cardLastFour')
    .addSelect('method.active', 'active')
    .addSelect('method.createdAt', 'createdAt')
    .where('owner.id IN (:...ids)', { ids })
    .getRawMany());
  const byUser = new Map(users.map((user) => [user.id, user] as const));
  for (const method of methods) {
    const row = method as Record<string, unknown>;
    const userId = rawValue(row, 'userId');
    const owner = typeof userId === 'string' ? byUser.get(userId) : undefined;
    if (!owner) continue;
    const brand = rawValue(row, 'cardBrand');
    const lastFour = rawValue(row, 'cardLastFour');
    owner.paymentMethods.push({
      type: String(rawValue(row, 'type') ?? '') as PaymentMethodType,
      cardBrand: typeof brand === 'string' ? brand : null,
      cardLastFour: typeof lastFour === 'string' ? lastFour : null,
      active: asFlag(rawValue(row, 'active')),
      createdAt: asDate(rawValue(row, 'createdAt')) ?? new Date(0),
    } as PaymentMethod);
  }
}

async function listMembers(forceAsaas = false) {
  let stripeReady = true;
  const asaasPromise = loadAsaasSnapshot(forceAsaas).then((snapshot) => snapshot ? indexAsaasCustomers(snapshot) : null);
  const stripePromise = loadStripeSubscriptions(forceAsaas)
    .then((rows) => (rows ? indexStripeSubscriptions(rows as StripeDeskSource[]) : null))
    .catch((error: unknown) => {
      stripeReady = false;
      console.error('Falha ao consultar assinaturas na Stripe:', error);
      return null as StripeDeskIndex | null;
    });
  const plansPromise = AppDataSource.getRepository(Plan).find();
  const boletoPromise = boletoCustomerIds().catch((error: unknown) => {
    console.error('Falha ao identificar pagamentos por boleto:', error);
    return new Set<string>();
  });
  const users = await AppDataSource.getRepository(User)
    .createQueryBuilder('user')
    .leftJoinAndSelect('user.subscriptions', 'subscription')
    .leftJoinAndSelect('subscription.plan', 'plan')
    .where('user.role = :role', { role: UserRole.CUSTOMER })
    .orderBy('user.createdAt', 'DESC')
    .take(1000)
    .getMany();

  for (const user of users) {
    user.paymentMethods = [];
    for (const subscription of user.subscriptions ?? []) subscription.invoices = [];
  }

  const [asaasIndex, boletoIds, stripeIndex, plans] = await Promise.all([
    asaasPromise,
    boletoPromise,
    stripePromise,
    plansPromise,
    attachPaidInvoices(users),
    attachPaymentMethods(users),
  ]);

  const joined = [];
  const unsigned = [];
  for (const user of users) {
    const match = asaasIndex ? asaasDeskForMember(asaasIndex, memberIdentity(user)) : null;
    const stripeMatch = stripeIndex
      ? stripeDeskForMember(stripeIndex, {
        id: user.id,
        email: user.email,
        stripeCustomerId: user.stripeCustomerId,
      }, plans)
      : null;
    const member = applyStripeDesk(attachAsaasDesk(serializeMember(user, boletoIds), match), stripeMatch);
    if (hasSigned(user) || match?.signed || stripeMatch?.signed) joined.push(member);
    else unsigned.push(member);
  }

  joined.sort((a, b) => {
    const aActive = a.subscription?.active || a.asaas?.active ? 1 : 0;
    const bActive = b.subscription?.active || b.asaas?.active ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    const aTime = a.asaas?.validUntil || a.subscription?.validUntil || a.subscription?.startedAt || a.createdAt;
    const bTime = b.asaas?.validUntil || b.subscription?.validUntil || b.subscription?.startedAt || b.createdAt;
    return +new Date(bTime) - +new Date(aTime);
  });

  return { joined, unsigned, stripeReady };
}

function rejectAfter(ms: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

async function storeMembersCache(generation: number, payload: MembersCache) {
  if (generation !== cacheGeneration) return;
  await cacheSet(MEMBERS_CACHE_KEY, payload, MEMBERS_CACHE_TTL);
}

async function rebuildMembersCache(generation: number) {
  if (generation !== cacheGeneration) return;
  try {
    const payload = await listMembers(false);
    if (!payload.stripeReady) return;
    await storeMembersCache(generation, { joined: payload.joined, unsigned: payload.unsigned });
  } catch (error) {
    console.error('Falha ao atualizar o cache do atendimento:', error);
  }
}

function scheduleMembersRefresh() {
  const now = Date.now();
  if (deskRefreshRunning || (deskRefreshAt && now - deskRefreshAt < DESK_REFRESH_INTERVAL_MS)) return;
  deskRefreshRunning = true;
  const generation = cacheGeneration;
  void (async () => {
    try {
      try {
        await repairPaidThroughSubscriptions(false);
      } catch (error) {
        console.error('Falha ao reparar períodos pagos:', error);
      }
      await syncRecentStripeSubscriptionsInBackground();
      try {
        await reconcileTironiTechPixLinks();
      } catch (error) {
        console.error('Falha ao confirmar PIX da Tironi Tech:', error);
      }
      if (generation !== cacheGeneration) return;
      await rebuildMembersCache(generation);
      if (generation === cacheGeneration) deskRefreshAt = Date.now();
    } catch (error) {
      console.error('Falha ao atualizar a lista de atendimento:', error);
    } finally {
      deskRefreshRunning = false;
    }
  })();
}

export function noteMembersChanged() {
  cacheGeneration += 1;
  return cacheDel(MEMBERS_CACHE_KEY);
}

atendimentoRouter.get('/members', async (req, res) => {
  const refresh = String(req.query.refresh || '') === '1';
  if (!refresh) {
    const cached = await cacheGet<MembersCache>(MEMBERS_CACHE_KEY);
    if (cached) {
      res.json(cached);
      scheduleMembersRefresh();
      return;
    }
  }

  const generation = refresh ? ++cacheGeneration : cacheGeneration;
  let cacheThisResponse = true;
  if (refresh) {
    const pending = Promise.all([
      repairPaidThroughSubscriptions(true).catch((error: unknown) => {
        console.error('Falha ao reparar períodos pagos:', error);
      }),
      reconcilePaidPixSessions().catch((error: unknown) => {
        console.error('Falha ao reconciliar PIX pagos:', error);
      }),
      syncRecentStripeSubscriptions().catch((error: unknown) => {
        console.error('Sincronização Stripe no atualizar:', error);
      }),
    ]);
    const budget = rejectAfter(REFRESH_SYNC_BUDGET_MS, 'stripe-sync-timeout');
    let syncFinished = false;
    try {
      await Promise.race([
        pending.then(() => { syncFinished = true; }),
        budget.promise,
      ]);
    } catch (error) {
      console.error('Sincronização Stripe no atualizar:', error);
    } finally {
      budget.cancel();
    }
    if (syncFinished) deskRefreshAt = Date.now();
    else {
      cacheThisResponse = false;
      void pending.then(() => rebuildMembersCache(generation));
    }
  }

  const listed = await listMembers(refresh);
  const payload = { joined: listed.joined, unsigned: listed.unsigned };
  res.json(payload);
  if (cacheThisResponse && listed.stripeReady) await storeMembersCache(generation, payload);
  if (!refresh) scheduleMembersRefresh();
});

atendimentoRouter.post('/members/:id/cashback-use', async (req, res) => {
  const userRepo = AppDataSource.getRepository(User);
  const user = await userRepo.findOne({
    where: { id: req.params.id, role: UserRole.CUSTOMER },
    relations: ['subscriptions', 'subscriptions.plan', 'subscriptions.invoices', 'paymentMethods'],
  });
  if (!user || !hasJoined(user)) {
    return res.status(404).json({ message: 'Cliente do clube n\u00e3o encontrado.' });
  }

  let boletoIds = new Set<string>();
  try {
    boletoIds = await boletoCustomerIds();
  } catch (error) {
    console.error('Falha ao identificar pagamentos por boleto:', error);
  }
  const asaasIndex = await loadAsaasSnapshot().then((snapshot) => snapshot ? indexAsaasCustomers(snapshot) : null);
  const member = withAsaasDesk(serializeMember(user, boletoIds), asaasIndex, user);
  if (!member.cashback.eligible) {
    return res.status(400).json({ message: 'Este cliente n\u00e3o tem cashback de lan\u00e7amento.' });
  }
  if (user.launchCashbackUsedAt) {
    return res.status(409).json({ message: 'Cashback j\u00e1 utilizado.', member });
  }

  user.launchCashbackUsedAt = new Date();
  user.launchCashbackUsedById = req.auth?.sub ?? null;
  await userRepo.save(user);
  await noteMembersChanged();
  await audit({
    actorUserId: req.auth?.sub ?? null,
    action: 'LAUNCH_CASHBACK_USED',
    entity: 'user',
    entityId: user.id,
    metadata: { amountCents: member.cashback.amountCents },
  });

  res.json(withAsaasDesk(serializeMember(user, boletoIds), asaasIndex, user));
});
