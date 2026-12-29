const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
process.env.DB_TYPE = 'sqlite';
process.env.DB_PATH = path.join(__dirname, '..', 'data', `asaas-membership-${process.pid}.sqlite`);
process.env.TYPEORM_SYNCHRONIZE = 'true';
process.env.STRIPE_SECRET_KEY = '';
process.env.REDIS_URL = '';
process.env.ASAAS_API_KEY = '';
const { AppDataSource: db } = require('../dist/config/data-source');
const { User } = require('../dist/entities/User');
const { Plan } = require('../dist/entities/Plan');
const { Subscription } = require('../dist/entities/Subscription');
const { Invoice } = require('../dist/entities/Invoice');
const { PaymentMethod } = require('../dist/entities/PaymentMethod');
const { persistAsaasMembershipForUser, persistAsaasPayment, cancelAsaasMembership } = require('../dist/services/asaas-membership');
const { seedInitialData } = require('../dist/services/seed');

function clientFor(customer, subscription, payments) {
  const deleted = [];
  return {
    deleted,
    client: {
      findCustomers: async (query) => {
        if (query.email && customer.email === query.email) return [customer];
        if (query.cpfCnpj && String(customer.cpfCnpj).replace(/\D/g, '') === query.cpfCnpj) return [customer];
        return [];
      },
      getCustomer: async (id) => (id === customer.id ? customer : null),
      listSubscriptions: async (id) => (id === customer.id ? [subscription] : []),
      listPayments: async (id) => (id === customer.id ? payments : []),
      getPayment: async (id) => payments.find((payment) => payment.id === id) ?? null,
      deleteSubscription: async (id) => { deleted.push(id); },
    },
  };
}

before(async () => {
  await db.initialize();
  await seedInitialData();
});
after(async () => {
  await db.destroy();
  fs.rmSync(process.env.DB_PATH, { force: true });
});

test('first dashboard sync stores Asaas customer, subscription, and payment ids', async () => {
  const plan = await db.getRepository(Plan).findOneByOrFail({ code: 'LAUNCH' });
  const user = await db.getRepository(User).save({
    email: 'asaas-basic@ops.invalid',
    passwordHash: 'unused',
    role: 'CUSTOMER',
    name: 'Loja Asaas',
    companyName: 'Loja Asaas',
    document: '04252011000110',
  });
  const customer = { id: 'cus_basic_1', email: user.email, cpfCnpj: user.document, name: user.name };
  const subscription = {
    id: 'sub_basic_1',
    customer: customer.id,
    value: 149.97,
    cycle: 'MONTHLY',
    status: 'ACTIVE',
    billingType: 'CREDIT_CARD',
    description: 'Plano Basic',
    dateCreated: '2026-12-01',
    nextDueDate: '2027-01-01',
    deleted: false,
  };
  const payments = [{
    id: 'pay_basic_1',
    customer: customer.id,
    subscription: subscription.id,
    value: 149.97,
    status: 'RECEIVED',
    billingType: 'CREDIT_CARD',
    paymentDate: '2026-12-01',
    dueDate: '2026-12-01',
    description: 'Plano Basic',
  }];
  const saved = await persistAsaasMembershipForUser(user, clientFor(customer, subscription, payments).client);
  assert.equal(saved.provider, 'asaas');
  assert.equal(saved.gatewayCustomerId, 'cus_basic_1');
  assert.equal(saved.gatewaySubscriptionId, 'sub_basic_1');
  assert.equal(saved.status, 'ACTIVE');
  assert.equal(saved.plan.code, plan.code);
  const invoice = await db.getRepository(Invoice).findOneByOrFail({ gatewayInvoiceId: 'pay_basic_1' });
  assert.equal(invoice.status, 'PAID');
  const method = await db.getRepository(PaymentMethod).findOneByOrFail({ user: { id: user.id }, active: true });
  assert.equal(method.provider, 'asaas');
  assert.equal(method.type, 'CREDIT_CARD');
});

test('cancel deletes the Asaas subscription and records the local cancellation', async () => {
  const user = await db.getRepository(User).findOneByOrFail({ email: 'asaas-basic@ops.invalid' });
  const local = await db.getRepository(Subscription).findOne({ where: { user: { id: user.id } }, relations: ['user', 'plan'] });
  const customer = { id: 'cus_basic_1', email: user.email, cpfCnpj: user.document, name: user.name };
  const remote = {
    id: 'sub_basic_1',
    customer: customer.id,
    value: 149.97,
    status: 'ACTIVE',
    billingType: 'CREDIT_CARD',
    description: 'Plano Basic',
    deleted: false,
  };
  const fake = clientFor(customer, remote, []);
  const cancelled = await cancelAsaasMembership(local, fake.client);
  assert.deepEqual(fake.deleted, ['sub_basic_1']);
  assert.ok(cancelled.cancelledAt);
  const stored = await db.getRepository(Subscription).findOneByOrFail({ id: local.id });
  assert.ok(stored.cancelledAt);
  assert.equal(stored.gatewaySubscriptionId, 'sub_basic_1');
});

test('webhook persist matches a unique club user and ignores a shared Asaas customer', async () => {
  const user = await db.getRepository(User).save({
    email: 'unique-asaas@ops.invalid',
    passwordHash: 'unused',
    role: 'CUSTOMER',
    name: 'Unico',
    document: '39053344705',
  });
  const customer = { id: 'cus_unique', email: user.email, cpfCnpj: user.document };
  const subscription = {
    id: 'sub_unique',
    customer: customer.id,
    value: 149.97,
    status: 'ACTIVE',
    billingType: 'BOLETO',
    description: 'Plano Basic',
    dateCreated: '2026-12-10',
    nextDueDate: '2027-01-10',
    deleted: false,
  };
  const payments = [{
    id: 'pay_unique',
    customer: customer.id,
    subscription: subscription.id,
    value: 149.97,
    status: 'CONFIRMED',
    billingType: 'BOLETO',
    paymentDate: '2026-12-10',
    dueDate: '2026-12-10',
    description: 'Plano Basic',
  }];
  const applied = await persistAsaasPayment('pay_unique', clientFor(customer, subscription, payments).client);
  assert.equal(applied.applied, true);
  const stored = await db.getRepository(Subscription).findOneByOrFail({ gatewaySubscriptionId: 'sub_unique' });
  assert.equal(stored.gatewayCustomerId, 'cus_unique');

  await db.getRepository(User).save({
    email: 'other-asaas@ops.invalid',
    passwordHash: 'unused',
    role: 'CUSTOMER',
    name: 'Outro',
    document: user.document,
  });
  const ambiguous = await persistAsaasPayment('pay_unique', clientFor(customer, subscription, payments).client);
  assert.equal(ambiguous.applied, false);
  assert.equal(ambiguous.reason, 'unmatched_customer');
});
