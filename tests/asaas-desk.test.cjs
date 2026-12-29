const { test } = require('node:test');
const assert = require('node:assert/strict');
const { indexAsaasCustomers, asaasDeskForMember, attachAsaasDesk } = require('../dist/services/asaas-desk');

const now = new Date('2026-11-10T15:00:00.000Z');

function snapshot(extra = {}) {
  return {
    customers: [{ id: 'cus_1', name: 'Chorão Presentes', email: 'paulovchorao.mtb@gmail.com', cpfCnpj: '43.083.808/0001-92' }],
    subscriptions: [{
      id: 'sub_1',
      customer: 'cus_1',
      value: 297.97,
      cycle: 'MONTHLY',
      status: 'ACTIVE',
      billingType: 'PIX',
      description: 'Plano Prioridade',
      dateCreated: '2026-11-02',
      nextDueDate: '2026-12-02',
      deleted: false,
    }],
    payments: [{
      id: 'pay_1',
      customer: 'cus_1',
      subscription: 'sub_1',
      value: 297.97,
      status: 'RECEIVED',
      billingType: 'PIX',
      paymentDate: '2026-11-02',
      dueDate: '2026-11-02',
    }],
    ...extra,
  };
}

test('a paid Asaas subscription matches the club member by email and shows an active plan', () => {
  const match = asaasDeskForMember(indexAsaasCustomers(snapshot()), {
    email: 'PauloVChorao.mtb@gmail.com',
    document: null,
  }, now);
  assert.equal(match.signed, true);
  assert.equal(match.active, true);
  assert.equal(match.status, 'ACTIVE');
  assert.equal(match.plan.name, 'Plano Prioridade');
  assert.equal(match.plan.monthlyPriceCents, 29797);
  assert.equal(match.paymentMethod.type, 'PIX_RECURRING');
  assert.equal(match.paymentMethod.provider, 'asaas');
  assert.match(match.validUntil, /^2026-12-02/);
});

test('the same payer matches by CNPJ when the e-mail differs', () => {
  const match = asaasDeskForMember(indexAsaasCustomers(snapshot()), {
    email: 'outro@example.com',
    document: '43083808000192',
  }, now);
  assert.equal(match.active, true);
  assert.equal(match.plan.name, 'Plano Prioridade');
});

test('a second Basic charge three days later stays one subscription and is not a renewal', () => {
  const data = snapshot();
  data.subscriptions = [
    { ...data.subscriptions[0], id: 'sub_first', value: 149.97, billingType: 'CREDIT_CARD', description: 'Plano Basic', dateCreated: '2026-11-06', nextDueDate: '2026-12-06' },
    { ...data.subscriptions[0], id: 'sub_second', value: 149.97, billingType: 'CREDIT_CARD', description: 'Plano Basic', dateCreated: '2026-11-09', nextDueDate: '2026-12-09' },
  ];
  data.payments = [
    { id: 'pay_1', customer: 'cus_1', subscription: 'sub_first', value: 149.97, status: 'RECEIVED', billingType: 'CREDIT_CARD', paymentDate: '2026-11-06', dueDate: '2026-11-06' },
    { id: 'pay_2', customer: 'cus_1', subscription: 'sub_second', value: 149.97, status: 'RECEIVED', billingType: 'CREDIT_CARD', paymentDate: '2026-11-09', dueDate: '2026-11-09' },
  ];
  const match = asaasDeskForMember(indexAsaasCustomers(data), { email: 'paulovchorao.mtb@gmail.com' }, now);
  assert.equal(match.active, true);
  assert.equal(match.renewed, false);
  assert.equal(match.plan.name, 'Plano Basic');
  assert.equal(match.plan.monthlyPriceCents, 14997);
  assert.match(match.validUntil, /^2026-12-06/);
  assert.match(match.duplicateAt, /^2026-11-09/);
});

test('a payment in the next cycle renews the Asaas subscription once', () => {
  const data = snapshot();
  data.payments.push({
    id: 'pay_2', customer: 'cus_1', subscription: 'sub_1', value: 297.97, status: 'RECEIVED', billingType: 'PIX', paymentDate: '2026-12-02', dueDate: '2026-12-02',
  });
  const match = asaasDeskForMember(indexAsaasCustomers(data), { email: 'paulovchorao.mtb@gmail.com' }, new Date('2026-12-05T15:00:00.000Z'));
  assert.equal(match.renewed, true);
  assert.match(match.renewedAt, /^2026-12-02/);
  assert.equal(match.duplicateAt, null);
  assert.match(match.validUntil, /^2027-01-02/);
});

test('a doubled Asaas next due date does not push a November payment into January', () => {
  const data = snapshot();
  data.subscriptions[0].nextDueDate = '2027-01-13';
  data.subscriptions[0].dateCreated = '2026-11-13';
  data.payments[0].paymentDate = '2026-11-13';
  data.payments[0].dueDate = '2026-11-13';
  const match = asaasDeskForMember(indexAsaasCustomers(data), { email: 'paulovchorao.mtb@gmail.com' }, now);
  assert.match(match.validUntil, /^2026-12-13/);
  assert.equal(match.active, true);
});

test('an Asaas subscription without a received payment stays pending', () => {
  const data = snapshot();
  data.payments = [];
  const match = asaasDeskForMember(indexAsaasCustomers(data), { email: 'paulovchorao.mtb@gmail.com' }, now);
  assert.equal(match.signed, true);
  assert.equal(match.active, false);
  assert.equal(match.status, 'PENDING');
});

test('a paid month keeps access after the Asaas subscription is inactivated', () => {
  const data = snapshot();
  data.subscriptions[0].status = 'INACTIVE';
  const match = asaasDeskForMember(indexAsaasCustomers(data), { email: 'paulovchorao.mtb@gmail.com' }, now);
  assert.equal(match.active, true);
  assert.equal(match.status, 'ACTIVE');
});

test('stripe and asaas stay side by side when both exist', () => {
  const match = asaasDeskForMember(indexAsaasCustomers(snapshot()), { email: 'paulovchorao.mtb@gmail.com' }, now);
  const merged = attachAsaasDesk({
    boleto: false,
    subscription: { status: 'CANCELLED', active: false, validUntil: '2026-11-04T17:50:55.000Z', plan: { name: 'Plano Prioridade', monthlyPriceCents: 29797 } },
    paymentMethod: { type: 'CREDIT_CARD', cardBrand: 'visa', cardLastFour: '7812' },
  }, match);
  assert.equal(merged.subscription.status, 'CANCELLED');
  assert.equal(merged.subscription.plan.name, 'Plano Prioridade');
  assert.equal(merged.paymentMethod.cardLastFour, '7812');
  assert.equal(merged.asaas.active, true);
  assert.equal(merged.asaas.plan.name, 'Plano Prioridade');
  assert.equal(merged.asaas.paymentMethod.provider, 'asaas');
});

test('a customer without the same e-mail still matches a unique company name', () => {
  const data = snapshot({
    customers: [{ id: 'cus_1', name: 'Paulo', email: 'outro@asaas.com', company: 'Chorão Presentes', cpfCnpj: '00000000000000' }],
  });
  const match = asaasDeskForMember(indexAsaasCustomers(data), {
    email: 'paulovchorao.mtb@gmail.com',
    document: '43083808000192',
    companyName: 'Chorao Presentes',
  }, now);
  assert.equal(match.active, true);
});

test('a store order is not shown as an Asaas club plan', () => {
  const data = snapshot({
    subscriptions: [{
      id: 'sub_order',
      customer: 'cus_1',
      value: 4582.39,
      cycle: 'MONTHLY',
      status: 'ACTIVE',
      billingType: 'PIX',
      description: 'Referente Pedido 95303.',
      dateCreated: '2026-11-29',
      nextDueDate: '2026-12-29',
      deleted: false,
    }],
    payments: [{
      id: 'pay_order',
      customer: 'cus_1',
      subscription: 'sub_order',
      value: 4582.39,
      status: 'RECEIVED',
      billingType: 'PIX',
      description: 'Referente Pedido 95303.',
      paymentDate: '2026-11-29',
      dueDate: '2026-11-29',
    }],
  });
  const match = asaasDeskForMember(indexAsaasCustomers(data), { email: 'paulovchorao.mtb@gmail.com' }, now);
  assert.equal(match, null);
});

test('a club plan on the person name still shows when the CNPJ only has a store order', () => {
  const data = snapshot({
    customers: [
      { id: 'cus_cnpj', name: '64.962.199 MARIA EDENIR BERRI FRANKENBERGER', email: 'loja@example.com', cpfCnpj: '64.962.199/0001-11' },
      { id: 'cus_cpf', name: 'Maria Edenir Berri Frankenberger', email: 'pessoa@example.com', cpfCnpj: '767.484.139-15' },
    ],
    subscriptions: [{
      id: 'sub_basic',
      customer: 'cus_cpf',
      value: 149.97,
      cycle: 'MONTHLY',
      status: 'ACTIVE',
      billingType: 'CREDIT_CARD',
      description: 'Assinatura do Plano Basic - Club de Vantagens Empresariais',
      dateCreated: '2026-11-10',
      nextDueDate: '2026-12-10',
      deleted: false,
    }],
    payments: [
      {
        id: 'pay_store',
        customer: 'cus_cnpj',
        value: 1813.38,
        status: 'RECEIVED',
        billingType: 'PIX',
        description: 'Referente Pedido 98308.',
        paymentDate: '2026-12-08',
        dueDate: '2026-12-13',
      },
      {
        id: 'pay_basic',
        customer: 'cus_cpf',
        subscription: 'sub_basic',
        value: 149.97,
        status: 'CONFIRMED',
        billingType: 'CREDIT_CARD',
        paymentDate: null,
        clientPaymentDate: '2026-11-10',
        dueDate: '2026-11-10',
      },
    ],
  });
  const match = asaasDeskForMember(indexAsaasCustomers(data), {
    email: 'icafrank@gmail.com',
    document: '64962199000111',
    name: 'Luiz Ambrosio Frankenberger',
    companyName: 'MARIA EDENIR BERRI FRANKENBERGER',
  }, new Date('2026-12-08T15:00:00.000Z'));
  assert.equal(match.signed, true);
  assert.equal(match.active, true);
  assert.equal(match.status, 'ACTIVE');
  assert.equal(match.plan.name, 'Plano Basic');
  assert.equal(match.plan.monthlyPriceCents, 14997);
  assert.equal(match.paymentMethod.type, 'CREDIT_CARD');
  assert.match(match.validUntil, /^2026-12-10/);
});

test('a repeated person name still shows the only Club charge on that name', () => {
  const data = snapshot({
    customers: [
      { id: 'cus_store', name: 'Priscila Guedes Ayres', email: 'staart.seg@gmail.com', cpfCnpj: '59.941.177/0001-35' },
      { id: 'cus_club', name: 'Priscila Guedes Ayres', email: 'priscilaguedes357@gmail.com', cpfCnpj: '082.183.439-89' },
    ],
    subscriptions: [{
      id: 'sub_basic',
      customer: 'cus_club',
      value: 149.97,
      cycle: 'MONTHLY',
      status: 'ACTIVE',
      billingType: 'CREDIT_CARD',
      description: 'Assinatura do Plano Basic - Club de Vantagens Empresariais',
      dateCreated: '2026-12-21',
      nextDueDate: '2027-01-21',
      deleted: false,
    }],
    payments: [
      {
        id: 'pay_store',
        customer: 'cus_store',
        value: 1151.6,
        status: 'RECEIVED',
        billingType: 'PIX',
        description: 'Referente Pedido 98884.',
        paymentDate: '2026-12-20',
        dueDate: '2026-12-25',
      },
      {
        id: 'pay_basic',
        customer: 'cus_club',
        subscription: 'sub_basic',
        value: 149.97,
        status: 'CONFIRMED',
        billingType: 'CREDIT_CARD',
        paymentDate: null,
        clientPaymentDate: '2026-12-21',
        dueDate: '2026-12-21',
      },
    ],
  });
  const match = asaasDeskForMember(indexAsaasCustomers(data), {
    email: 'desarttec.seg@gmail.com',
    document: '59941377000123',
    name: 'Priscila Guedes Ayres',
    companyName: 'ECO PRINT TORRES (STAARTFC)',
  }, new Date('2026-12-21T16:00:00.000Z'));
  assert.equal(match.signed, true);
  assert.equal(match.active, true);
  assert.equal(match.plan.name, 'Plano Basic');
  assert.equal(match.plan.monthlyPriceCents, 14997);
  assert.match(match.validUntil, /^2027-01-21/);
});

test('two Club charges on the same person name stay unmatched', () => {
  const data = snapshot({
    customers: [
      { id: 'cus_a', name: 'Priscila Guedes Ayres', email: 'a@example.com', cpfCnpj: '08218343989' },
      { id: 'cus_b', name: 'Priscila Guedes Ayres', email: 'b@example.com', cpfCnpj: '11144477735' },
    ],
    subscriptions: [
      { id: 'sub_a', customer: 'cus_a', value: 149.97, cycle: 'MONTHLY', status: 'ACTIVE', billingType: 'CREDIT_CARD', description: 'Plano Basic', dateCreated: '2026-12-21', nextDueDate: '2027-01-21', deleted: false },
      { id: 'sub_b', customer: 'cus_b', value: 149.97, cycle: 'MONTHLY', status: 'ACTIVE', billingType: 'CREDIT_CARD', description: 'Plano Basic', dateCreated: '2026-12-21', nextDueDate: '2027-01-21', deleted: false },
    ],
    payments: [
      { id: 'pay_a', customer: 'cus_a', subscription: 'sub_a', value: 149.97, status: 'CONFIRMED', billingType: 'CREDIT_CARD', clientPaymentDate: '2026-12-21', dueDate: '2026-12-21' },
      { id: 'pay_b', customer: 'cus_b', subscription: 'sub_b', value: 149.97, status: 'CONFIRMED', billingType: 'CREDIT_CARD', clientPaymentDate: '2026-12-21', dueDate: '2026-12-21' },
    ],
  });
  const match = asaasDeskForMember(indexAsaasCustomers(data), {
    email: 'desarttec.seg@gmail.com',
    document: '59941377000123',
    name: 'Priscila Guedes Ayres',
  }, new Date('2026-12-21T16:00:00.000Z'));
  assert.equal(match, null);
});

test('a store order does not replace the club plan on the same Asaas customer', () => {
  const data = snapshot();
  data.subscriptions.push({
    id: 'sub_order',
    customer: 'cus_1',
    value: 4582.39,
    cycle: 'MONTHLY',
    status: 'ACTIVE',
    billingType: 'PIX',
    description: 'Referente Pedido 95303.',
    dateCreated: '2026-11-29',
    nextDueDate: '2026-12-29',
    deleted: false,
  });
  data.payments.push({
    id: 'pay_order',
    customer: 'cus_1',
    value: 4582.39,
    status: 'RECEIVED',
    billingType: 'PIX',
    description: 'Referente Pedido 95303.',
    paymentDate: '2026-11-29',
    dueDate: '2026-11-29',
  });
  const match = asaasDeskForMember(indexAsaasCustomers(data), { email: 'paulovchorao.mtb@gmail.com' }, now);
  assert.equal(match.plan.name, 'Plano Prioridade');
  assert.equal(match.plan.monthlyPriceCents, 29797);
  assert.match(match.validUntil, /^2026-12-02/);
});

test('CPF de outro cadastro não duplica acesso do titular confirmado', () => {
  const data = snapshot();
  const customer = data.customers[0];
  customer.id = data.subscriptions[0].customer = data.payments[0].customer = 'cus_000225538011';
  customer.email = 'titular@example.org';
  const index = indexAsaasCustomers(data);
  assert.equal(asaasDeskForMember(index, { document: customer.cpfCnpj, email: 'outro@example.org' }, now), null);
  assert.equal(asaasDeskForMember(index, { email: customer.email }, now).active, true);
});
