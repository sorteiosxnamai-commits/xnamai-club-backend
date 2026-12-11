const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AppDataSource } = require('../dist/config/data-source');
const { applyTironiPixLinkPayment, reconcileTironiTechPixLinks } = require('../dist/services/asaas-pix');

const user = { id: 'user-1', email: 'loja@example.com', document: '04.252.011/0001-10', role: 'CUSTOMER' };
const plan = { id: 'plan-1', code: 'LAUNCH', active: true };

function chain(many, one) {
  const query = {
    where() { return query; },
    andWhere() { return query; },
    getMany: async () => many,
    getOne: async () => one,
  };
  return query;
}

test('a paid Tironi Tech PIX link activates the member with the same CNPJ', async () => {
  const original = AppDataSource.getRepository;
  const saved = { subscription: null, invoice: null, method: null };
  const repos = {
    User: { createQueryBuilder: () => chain([user], user) },
    Plan: { findOneBy: async () => plan },
    Invoice: { findOne: async () => null, create: (row) => row, save: async (row) => { saved.invoice = row; return row; } },
    Subscription: {
      findOne: async () => null,
      create: (row) => ({ id: 'sub-1', ...row }),
      save: async (row) => { saved.subscription = row; return row; },
    },
    PaymentMethod: {
      findOne: async () => null,
      create: (row) => row,
      save: async (row) => { saved.method = row; return row; },
      find: async () => [],
    },
    AuditLog: { create: (row) => row, save: async (row) => row },
  };
  AppDataSource.getRepository = (entity) => {
    assert.ok(repos[entity.name], entity.name);
    return repos[entity.name];
  };
  const payment = {
    id: 'pay_tironi_1',
    customer: 'cus_tironi',
    value: 199.99,
    status: 'RECEIVED',
    billingType: 'PIX',
    paymentLink: 'abss5rfg4vf41yac',
    paymentDate: '2026-12-02',
  };
  try {
    const matched = await applyTironiPixLinkPayment(payment, { id: 'cus_tironi', cpfCnpj: '04252011000110', email: 'outra@example.com' });
    assert.equal(matched.applied, true);
    assert.equal(saved.subscription.status, 'ACTIVE');
    assert.equal(saved.subscription.plan, plan);
    assert.equal(saved.invoice.gatewayInvoiceId, 'pay_tironi_1');
    assert.equal(saved.invoice.amountCents, 19999);
    assert.equal(saved.method.type, 'PIX_RECURRING');
    assert.equal(saved.method.provider, 'asaas');

    const wrongAmount = await applyTironiPixLinkPayment({ ...payment, id: 'pay_wrong', value: 10 }, { id: 'cus_tironi', cpfCnpj: '04252011000110' });
    assert.equal(wrongAmount.reason, 'amount_mismatch');

    AppDataSource.getRepository = (entity) => entity.name === 'User'
      ? { createQueryBuilder: () => chain([], null) }
      : repos[entity.name];
    const unknown = await applyTironiPixLinkPayment({ ...payment, id: 'pay_unknown' }, { id: 'cus_other', email: 'ninguem@example.com', cpfCnpj: '11222333000181' });
    assert.equal(unknown.reason, 'unmatched_customer');
    assert.equal((await applyTironiPixLinkPayment({ ...payment, paymentLink: 'outro-link' }, { id: 'cus_tironi' })).reason, 'not_club_pix');
  } finally {
    AppDataSource.getRepository = original;
  }
});

test('reconciliation counts only a new payment from the Tironi Tech link', async () => {
  const original = AppDataSource.getRepository;
  let invoices = 0;
  const repos = {
    User: { createQueryBuilder: () => chain([user], user) },
    Plan: { findOneBy: async () => plan },
    Invoice: {
      findOne: async () => null,
      create: (row) => row,
      save: async (row) => { invoices += 1; return row; },
    },
    Subscription: {
      findOne: async () => null,
      create: (row) => ({ id: 'sub-2', ...row }),
      save: async (row) => row,
    },
    PaymentMethod: { findOne: async () => null, create: (row) => row, save: async (row) => row, find: async () => [] },
    AuditLog: { create: (row) => row, save: async (row) => row },
  };
  AppDataSource.getRepository = (entity) => repos[entity.name];
  try {
    const confirmed = await reconcileTironiTechPixLinks({
      listPayments: async (paymentLink) => {
        assert.equal(paymentLink, 'abss5rfg4vf41yac');
        return [
          { id: 'pay_link', customer: 'cus_tironi', value: 199.99, status: 'RECEIVED', billingType: 'PIX', paymentLink, paymentDate: '2026-12-02' },
          { id: 'pay_other', customer: 'cus_tironi', value: 199.99, status: 'RECEIVED', billingType: 'PIX', paymentLink: 'outro', paymentDate: '2026-12-02' },
        ];
      },
      getCustomer: async () => ({ id: 'cus_tironi', cpfCnpj: '04252011000110', email: user.email }),
    });
    assert.equal(confirmed, 1);
    assert.equal(invoices, 1);
  } finally {
    AppDataSource.getRepository = original;
  }
});
