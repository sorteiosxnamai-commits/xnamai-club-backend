import { asaasAccountKeys, asaasConfigured, asaasDelete, asaasGet, asaasList } from '../config/asaas';
import { AppDataSource } from '../config/data-source';
import { Invoice, InvoiceStatus } from '../entities/Invoice';
import { PaymentMethod, PaymentMethodType } from '../entities/PaymentMethod';
import { Plan } from '../entities/Plan';
import { Subscription, SubscriptionStatus } from '../entities/Subscription';
import { User, UserRole } from '../entities/User';
import {
  asaasCycleCents,
  asaasMonthlyCents,
  isClubPayment,
  isStoreOrder,
  mapAsaasPaymentStatus,
  parseAsaasDate,
  reaisToCents,
  storeSubscriptionIds,
  type AsaasCustomer,
  type AsaasPayment,
  type AsaasSnapshot,
  type AsaasSubscription,
} from './asaas-billing';
import { asaasDeskForMember, indexAsaasCustomers, matchesAsaasOwner } from './asaas-desk';
import { audit } from './audit';
import { isAsaasMembership } from './gateway';
import { membershipAccess } from './membership-access';

export type AsaasMembershipClient = {
  findCustomers: (query: { email?: string; cpfCnpj?: string }) => Promise<AsaasCustomer[]>;
  getCustomer: (customerId: string) => Promise<AsaasCustomer | null>;
  listSubscriptions: (customerId: string) => Promise<AsaasSubscription[]>;
  listPayments: (customerId: string) => Promise<AsaasPayment[]>;
  getPayment: (paymentId: string) => Promise<AsaasPayment | null>;
  deleteSubscription: (subscriptionId: string) => Promise<void>;
};

const PAID = new Set(['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH', 'DUNNING_RECEIVED']);

function digits(value?: string | null) {
  return (value ?? '').replace(/\D/g, '');
}

function emailKey(value?: string | null) {
  const email = value?.trim().toLowerCase();
  return email && email.includes('@') ? email : '';
}

function addCalendarMonth(from: Date) {
  const next = new Date(from);
  next.setMonth(next.getMonth() + 1);
  return next;
}

function planCodeFrom(description: string | null | undefined, cycleCents: number) {
  const text = (description ?? '').toLowerCase();
  if (text.includes('prior') || text.includes('fast') || cycleCents === 29797 || cycleCents === 34999 || cycleCents === 59999) {
    return 'PRIORITY';
  }
  return 'LAUNCH';
}

function paymentMethodType(billingType?: string | null) {
  if (billingType === 'BOLETO') return PaymentMethodType.BOLETO;
  if (billingType === 'PIX') return PaymentMethodType.PIX_RECURRING;
  return PaymentMethodType.CREDIT_CARD;
}

function invoiceStatus(status?: string | null) {
  const mapped = mapAsaasPaymentStatus(status);
  if (mapped === 'PAID') return InvoiceStatus.PAID;
  if (mapped === 'FAILED') return InvoiceStatus.FAILED;
  if (mapped === 'CANCELLED') return InvoiceStatus.CANCELLED;
  return InvoiceStatus.PENDING;
}

async function firstSuccessful<T>(work: (apiKey: string) => Promise<T | null>) {
  let lastError: unknown;
  for (const apiKey of asaasAccountKeys()) {
    try {
      const result = await work(apiKey);
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return null;
}

export const liveAsaasMembershipClient: AsaasMembershipClient = {
  async findCustomers(query) {
    const found = new Map<string, AsaasCustomer>();
    for (const apiKey of asaasAccountKeys()) {
      const rows = await asaasList<AsaasCustomer>('/customers', {
        ...(query.email ? { email: query.email } : {}),
        ...(query.cpfCnpj ? { cpfCnpj: query.cpfCnpj } : {}),
      }, apiKey);
      for (const row of rows) if (row.id) found.set(row.id, row);
    }
    return [...found.values()];
  },
  async getCustomer(customerId) {
    return firstSuccessful((apiKey) => asaasGet<AsaasCustomer>(`/customers/${customerId}`, {}, apiKey));
  },
  async listSubscriptions(customerId) {
    const rows: AsaasSubscription[] = [];
    for (const apiKey of asaasAccountKeys()) {
      rows.push(...await asaasList<AsaasSubscription>('/subscriptions', { customer: customerId, includeDeleted: 'true' }, apiKey));
    }
    return rows;
  },
  async listPayments(customerId) {
    const rows: AsaasPayment[] = [];
    for (const apiKey of asaasAccountKeys()) {
      rows.push(...await asaasList<AsaasPayment>('/payments', { customer: customerId }, apiKey));
    }
    return rows;
  },
  async getPayment(paymentId) {
    return firstSuccessful((apiKey) => asaasGet<AsaasPayment>(`/payments/${paymentId}`, {}, apiKey));
  },
  async deleteSubscription(subscriptionId) {
    let lastError: unknown;
    for (const apiKey of asaasAccountKeys()) {
      try {
        await asaasDelete(`/subscriptions/${subscriptionId}`, apiKey);
        return;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (/404|não encontrad|not found|invalid/i.test(message)) continue;
        throw error;
      }
    }
    if (lastError) {
      const message = lastError instanceof Error ? lastError.message : String(lastError);
      if (/404|não encontrad|not found/i.test(message)) return;
      throw lastError;
    }
  },
};

async function uniqueClubUserForCustomer(customer: AsaasCustomer) {
  const users = AppDataSource.getRepository(User);
  const email = emailKey(customer.email);
  const document = digits(customer.cpfCnpj);
  const matches = new Map<string, User>();
  if (email) {
    const rows = await users.createQueryBuilder('user')
      .where('user.role = :role', { role: UserRole.CUSTOMER })
      .andWhere('LOWER(user.email) = :email', { email })
      .getMany();
    for (const row of rows) matches.set(row.id, row);
  }
  if (document.length >= 11) {
    const rows = await users.createQueryBuilder('user')
      .where('user.role = :role', { role: UserRole.CUSTOMER })
      .andWhere("REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(user.document, ''), '.', ''), '/', ''), '-', ''), ' ', '') = :document", { document })
      .getMany();
    for (const row of rows) matches.set(row.id, row);
  }
  for (const [id, row] of matches) {
    if (!matchesAsaasOwner(customer, row.email)) matches.delete(id);
  }
  if (matches.size !== 1) return null;
  return [...matches.values()][0];
}

async function customersForUser(user: User, client: AsaasMembershipClient) {
  const found = new Map<string, AsaasCustomer>();
  const email = emailKey(user.email);
  const document = digits(user.document);
  if (email) {
    for (const customer of await client.findCustomers({ email })) found.set(customer.id, customer);
  }
  if (document.length >= 11) {
    for (const customer of await client.findCustomers({ cpfCnpj: document })) found.set(customer.id, customer);
  }
  return [...found.values()].filter(customer => matchesAsaasOwner(customer, email));
}

function clubSnapshot(customers: AsaasCustomer[], subscriptions: AsaasSubscription[], payments: AsaasPayment[]): AsaasSnapshot {
  const storeIds = storeSubscriptionIds(subscriptions);
  return {
    customers,
    subscriptions: subscriptions.filter((subscription) => !isStoreOrder(subscription.description)),
    payments: payments.filter((payment) => isClubPayment(payment, storeIds)),
  };
}

function latestClubSubscription(subscriptions: AsaasSubscription[]) {
  return subscriptions
    .filter((subscription) => !subscription.deleted && !isStoreOrder(subscription.description))
    .sort((a, b) => {
      const active = Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE');
      if (active) return active;
      return (parseAsaasDate(b.dateCreated)?.getTime() ?? 0) - (parseAsaasDate(a.dateCreated)?.getTime() ?? 0);
    })[0] ?? null;
}

async function alreadyOwnedByAnotherUser(userId: string, customerId: string | null, subscriptionId: string | null) {
  const repo = AppDataSource.getRepository(Subscription);
  if (subscriptionId) {
    const owned = await repo.findOne({ where: { gatewaySubscriptionId: subscriptionId }, relations: ['user'] });
    if (owned?.user?.id && owned.user.id !== userId) return true;
  }
  if (customerId) {
    const rows = await repo.find({ where: { gatewayCustomerId: customerId, provider: 'asaas' }, relations: ['user'] });
    if (rows.some((row) => row.user?.id && row.user.id !== userId)) return true;
  }
  return false;
}

async function savePaymentMethod(user: User, type: PaymentMethodType) {
  const repo = AppDataSource.getRepository(PaymentMethod);
  const providerPaymentMethodId = `asaas-${type.toLowerCase()}:${user.id}`;
  const methods = await repo.find({ where: { user: { id: user.id } } });
  const current = methods.find((method) => method.providerPaymentMethodId === providerPaymentMethodId);
  for (const method of methods) {
    if (method.providerPaymentMethodId !== providerPaymentMethodId) method.active = false;
  }
  if (methods.length) await repo.save(methods);
  if (current) {
    current.type = type;
    current.provider = 'asaas';
    current.active = true;
    await repo.save(current);
    return;
  }
  await repo.save(repo.create({
    user,
    type,
    provider: 'asaas',
    providerPaymentMethodId,
    cardBrand: type === PaymentMethodType.CREDIT_CARD ? 'Cartão' : null,
    cardLastFour: null,
    active: true,
  }));
}

async function saveInvoices(subscription: Subscription, payments: AsaasPayment[]) {
  const repo = AppDataSource.getRepository(Invoice);
  for (const payment of payments) {
    if (!payment.id) continue;
    const existing = await repo.findOne({ where: { gatewayInvoiceId: payment.id } });
    const paidAt = parseAsaasDate(payment.paymentDate || payment.clientPaymentDate || payment.dueDate);
    const dueDate = parseAsaasDate(payment.dueDate) ?? paidAt ?? new Date();
    const status = invoiceStatus(payment.status);
    if (existing) {
      existing.status = status;
      existing.amountCents = reaisToCents(payment.value ?? 0);
      existing.paidAt = status === InvoiceStatus.PAID ? (paidAt ?? existing.paidAt) : existing.paidAt;
      existing.dueDate = dueDate;
      existing.subscription = subscription;
      await repo.save(existing);
      continue;
    }
    await repo.save(repo.create({
      subscription,
      amountCents: reaisToCents(payment.value ?? 0),
      status,
      dueDate,
      paidAt: status === InvoiceStatus.PAID ? paidAt : null,
      gatewayInvoiceId: payment.id,
    }));
  }
}

export async function persistAsaasMembershipForUser(
  user: User,
  client: AsaasMembershipClient = liveAsaasMembershipClient,
) {
  if (!asaasConfigured() && client === liveAsaasMembershipClient) return null;

  const customers = await customersForUser(user, client);
  if (customers.length === 0) return null;

  const subscriptions: AsaasSubscription[] = [];
  const payments: AsaasPayment[] = [];
  for (const customer of customers) {
    subscriptions.push(...await client.listSubscriptions(customer.id));
    payments.push(...await client.listPayments(customer.id));
  }
  const snapshot = clubSnapshot(customers, subscriptions, payments);
  if (snapshot.subscriptions.length === 0 && snapshot.payments.length === 0) return null;

  const index = indexAsaasCustomers(snapshot);
  const match = asaasDeskForMember(index, { email: user.email, document: user.document }, new Date());
  if (!match?.signed) return null;

  const clubCustomers = customers.filter((customer) => {
    const customerSubs = snapshot.subscriptions.filter((row) => row.customer === customer.id);
    const customerPays = snapshot.payments.filter((row) => row.customer === customer.id);
    return customerSubs.length > 0 || customerPays.length > 0;
  });
  if (clubCustomers.length !== 1) return null;
  const customer = clubCustomers[0];
  const remoteSubscription = latestClubSubscription(snapshot.subscriptions.filter((row) => row.customer === customer.id));
  const clubPayments = snapshot.payments.filter((payment) => payment.customer === customer.id);
  if (await alreadyOwnedByAnotherUser(user.id, customer.id, remoteSubscription?.id ?? null)) return null;

  const cycleCents = remoteSubscription ? asaasCycleCents(remoteSubscription) : reaisToCents(clubPayments[0]?.value ?? 0);
  const monthlyCents = remoteSubscription ? asaasMonthlyCents(remoteSubscription) : cycleCents;
  const planCode = planCodeFrom(remoteSubscription?.description || clubPayments[0]?.description, cycleCents);
  const plan = await AppDataSource.getRepository(Plan).findOneBy({ code: planCode, active: true })
    ?? await AppDataSource.getRepository(Plan).findOneBy({ code: 'LAUNCH' });
  if (!plan) return null;

  const repo = AppDataSource.getRepository(Subscription);
  let local = remoteSubscription
    ? await repo.findOne({ where: { gatewaySubscriptionId: remoteSubscription.id }, relations: ['user', 'plan'] })
    : null;
  if (!local) {
    const current = await repo.find({ where: { user: { id: user.id } }, relations: ['user', 'plan'], order: { createdAt: 'DESC' } });
    local = current.find((row) => isAsaasMembership(row) && row.status !== SubscriptionStatus.CANCELLED)
      ?? current.find((row) => !row.gatewaySubscriptionId && row.provider !== 'stripe')
      ?? null;
    if (local && local.user?.id && local.user.id !== user.id) local = null;
  }
  if (!local) {
    local = repo.create({
      user,
      plan,
      provider: 'asaas',
      gatewayCustomerId: customer.id,
      gatewaySubscriptionId: remoteSubscription?.id ?? null,
    });
  }

  const paid = clubPayments
    .filter((payment) => PAID.has(payment.status ?? ''))
    .sort((a, b) => (parseAsaasDate(b.paymentDate || b.clientPaymentDate || b.dueDate)?.getTime() ?? 0)
      - (parseAsaasDate(a.paymentDate || a.clientPaymentDate || a.dueDate)?.getTime() ?? 0));
  const lastPaid = paid[0] ? parseAsaasDate(paid[0].paymentDate || paid[0].clientPaymentDate || paid[0].dueDate) : null;
  const periodEnd = match.validUntil ? new Date(match.validUntil) : (lastPaid ? addCalendarMonth(lastPaid) : parseAsaasDate(remoteSubscription?.nextDueDate));
  const remoteCancelled = !remoteSubscription || remoteSubscription.deleted || remoteSubscription.status !== 'ACTIVE';

  local.user = user;
  local.plan = plan;
  local.provider = 'asaas';
  local.gatewayCustomerId = customer.id;
  local.gatewaySubscriptionId = remoteSubscription?.id ?? local.gatewaySubscriptionId ?? null;
  local.billingAmountCents = monthlyCents || local.billingAmountCents;
  local.startedAt = local.startedAt ?? parseAsaasDate(remoteSubscription?.dateCreated) ?? lastPaid;
  local.currentPeriodStart = lastPaid ?? local.currentPeriodStart ?? local.startedAt;
  local.currentPeriodEnd = periodEnd ?? local.currentPeriodEnd;
  if (local.cancelledAt && remoteCancelled) {
    local.status = membershipAccess(local, paid.map((payment) => ({
      status: InvoiceStatus.PAID,
      paidAt: parseAsaasDate(payment.paymentDate || payment.clientPaymentDate || payment.dueDate),
      createdAt: parseAsaasDate(payment.dateCreated) ?? new Date(),
    }))).active ? SubscriptionStatus.ACTIVE : SubscriptionStatus.CANCELLED;
  } else if (remoteCancelled && match.status === 'CANCELLED') {
    local.status = SubscriptionStatus.CANCELLED;
    local.cancelledAt = local.cancelledAt ?? parseAsaasDate(remoteSubscription?.endDate) ?? new Date();
  } else if (match.status === 'PAST_DUE') {
    local.status = SubscriptionStatus.PAST_DUE;
  } else {
    local.status = SubscriptionStatus.ACTIVE;
    if (!remoteCancelled) local.cancelledAt = local.cancelledAt;
  }

  await repo.save(local);
  await saveInvoices(local, clubPayments);
  const billingType = remoteSubscription?.billingType || paid[0]?.billingType || clubPayments[0]?.billingType;
  await savePaymentMethod(user, paymentMethodType(billingType));
  return local;
}

export async function persistAsaasPayment(
  paymentId: string,
  client: AsaasMembershipClient = liveAsaasMembershipClient,
) {
  const payment = await client.getPayment(paymentId);
  if (!payment?.id || !payment.customer) return { applied: false, reason: 'not_club_payment' as const };
  if (!isClubPayment(payment)) return { applied: false, reason: 'not_club_payment' as const };
  const customer = await client.getCustomer(payment.customer);
  if (!customer) return { applied: false, reason: 'unmatched_customer' as const };
  const user = await uniqueClubUserForCustomer(customer);
  if (!user) return { applied: false, reason: 'unmatched_customer' as const };
  const saved = await persistAsaasMembershipForUser(user, client);
  return saved ? { applied: true as const, userId: user.id, subscriptionId: saved.id } : { applied: false as const, reason: 'not_club_payment' as const };
}

export async function cancelAsaasMembership(subscription: Subscription, client: AsaasMembershipClient = liveAsaasMembershipClient) {
  if (!isAsaasMembership(subscription) && subscription.provider !== 'asaas') {
    throw new Error('Esta assinatura não está vinculada ao Asaas.');
  }
  let remoteId = subscription.gatewaySubscriptionId;
  if (!remoteId && subscription.user) {
    const synced = await persistAsaasMembershipForUser(subscription.user, client);
    remoteId = synced?.gatewaySubscriptionId ?? null;
    if (synced) subscription = synced;
  }
  if (remoteId) await client.deleteSubscription(remoteId);
  const invoices = await AppDataSource.getRepository(Invoice).find({
    where: { subscription: { id: subscription.id }, status: InvoiceStatus.PAID },
  });
  subscription.cancelledAt = new Date();
  subscription.status = membershipAccess(subscription, invoices).active
    ? SubscriptionStatus.ACTIVE
    : SubscriptionStatus.CANCELLED;
  await AppDataSource.getRepository(Subscription).save(subscription);
  await audit({
    actorUserId: subscription.user?.id ?? null,
    action: 'SUBSCRIPTION_CANCELLED',
    entity: 'Subscription',
    entityId: subscription.id,
    metadata: { provider: 'asaas', gatewaySubscriptionId: remoteId, gatewayCustomerId: subscription.gatewayCustomerId },
  });
  return subscription;
}

export async function syncUserAsaasMembership(userId: string, client: AsaasMembershipClient = liveAsaasMembershipClient) {
  const user = await AppDataSource.getRepository(User).findOneBy({ id: userId });
  if (!user) return null;
  return persistAsaasMembershipForUser(user, client);
}
