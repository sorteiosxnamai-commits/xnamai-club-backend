const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { env } = require('../dist/config/env');
const { asaasWebhookHandler } = require('../dist/routes/webhooks');
const { parseAsaasWebhookEvent, processAsaasWebhook } = require('../dist/services/asaas-webhook');

const documentedPayment = {
  object: 'payment',
  id: 'pay_080225913252',
  dateCreated: '2021-01-01',
  customer: 'cus_G7Dvo4iphUNk',
  subscription: 'sub_VXJBYgP2u0eO',
  installment: '2765d086-c7c5-5cca-898a-4262d212587c',
  paymentLink: '123517639363',
  dueDate: '2021-01-01',
  originalDueDate: '2021-01-01',
  value: 100,
  netValue: 94.51,
  originalValue: null,
  interestValue: null,
  nossoNumero: null,
  description: 'Pedido 056984',
  externalReference: '056984',
  billingType: 'CREDIT_CARD',
  status: 'RECEIVED',
  pixTransaction: null,
  confirmedDate: '2021-01-01',
  paymentDate: '2021-01-01',
  clientPaymentDate: '2021-01-01',
  creditDate: '2021-02-01',
  invoiceUrl: 'https://www.asaas.com/i/080225913252',
  bankSlipUrl: null,
  transactionReceiptUrl: 'https://www.asaas.com/comprovantes/4937311816045162',
  invoiceNumber: '00005101',
  deleted: false,
  anticipated: false,
  anticipable: false,
  postalService: false,
  creditCard: {
    creditCardNumber: '8829',
    creditCardBrand: 'MASTERCARD',
    creditCardToken: 'a75a1d98-c52d-4a6b-a413-71e00b193c99',
  },
  discount: { value: 0, dueDateLimitDays: 0, limitedDate: null, type: 'FIXED' },
  fine: { value: 0, type: 'FIXED' },
  interest: { value: 0, type: 'PERCENTAGE' },
  split: [{
    id: 'c788f2e1-0a5b-41b9-b0be-ff3641fb0cbe',
    walletId: '48548710-9baa-4ec1-a11f-9010193527c6',
    fixedValue: 20,
    percentualValue: null,
    status: 'PENDING',
    refusalReason: null,
  }],
};

function envelope(event, payment, id = `evt_${event}_${payment?.id || 'none'}`) {
  return {
    id,
    event,
    dateCreated: '2024-06-12 16:45:03',
    account: { id: '47ed0d25-f9fb-4b35-b23a-d8895caf92b7', ownerId: null },
    payment,
  };
}

function response() {
  const result = { status: 200, body: null };
  return {
    result,
    status(code) { result.status = code; return this; },
    json(body) { result.body = body; return this; },
  };
}

describe('asaas webhook', { concurrency: false }, () => {
test('parser accepts the Asaas payment webhook envelope', () => {
  const parsed = parseAsaasWebhookEvent(envelope('PAYMENT_RECEIVED', documentedPayment, 'evt_05b708f961d739ea7eba7e4db318f621&368604920'));
  assert.equal(parsed.id, 'evt_05b708f961d739ea7eba7e4db318f621&368604920');
  assert.equal(parsed.event, 'PAYMENT_RECEIVED');
  assert.equal(parsed.dateCreated, '2024-06-12 16:45:03');
  assert.equal(parsed.accountId, '47ed0d25-f9fb-4b35-b23a-d8895caf92b7');
  assert.equal(parsed.payment.id, 'pay_080225913252');
  assert.equal(parsed.payment.billingType, 'CREDIT_CARD');
  assert.equal(parsed.payment.status, 'RECEIVED');
  assert.equal(parsed.payment.value, 100);
  assert.equal(parsed.payment.externalReference, '056984');
  assert.equal(parseAsaasWebhookEvent({ event: 'PAYMENT_RECEIVED' }), null);
  assert.equal(parseAsaasWebhookEvent([]), null);
});

test('asaas webhook requires its auth token and acknowledges other charges', async () => {
  const before = { ...env.asaas };
  env.asaas.webhookToken = 'token-xnamai-webhook-000000000000';
  env.asaas.tironiTechWebhookToken = 'token-tironi-webhook-000000000000';
  try {
    const missing = response();
    await asaasWebhookHandler({ headers: {}, body: envelope('PAYMENT_RECEIVED', documentedPayment, 'evt_missing_token') }, missing);
    assert.equal(missing.result.status, 401);

    env.asaas.webhookToken = '';
    env.asaas.tironiTechWebhookToken = '';
    const unconfigured = response();
    await asaasWebhookHandler({ headers: { 'asaas-access-token': 'token-xnamai-webhook-000000000000' }, body: envelope('PAYMENT_RECEIVED', documentedPayment, 'evt_unconfigured') }, unconfigured);
    assert.equal(unconfigured.result.status, 503);

    env.asaas.webhookToken = 'token-xnamai-webhook-000000000000';
    const card = response();
    await asaasWebhookHandler({
      headers: { 'asaas-access-token': 'token-xnamai-webhook-000000000000' },
      body: envelope('PAYMENT_RECEIVED', documentedPayment, 'evt_card_charge'),
    }, card);
    assert.equal(card.result.status, 200);
    assert.equal(card.result.body.ignored, 'not_club_pix');

    env.asaas.tironiTechWebhookToken = 'token-tironi-webhook-000000000000';
    const subscription = response();
    await asaasWebhookHandler({
      headers: { 'asaas-access-token': 'token-tironi-webhook-000000000000' },
      body: {
        id: 'evt_subscription_updated',
        event: 'SUBSCRIPTION_UPDATED',
        dateCreated: '2024-06-12 16:45:03',
        subscription: { object: 'subscription', id: 'sub_VXJBYgP2u0eO', status: 'ACTIVE' },
      },
    }, subscription);
    assert.equal(subscription.result.status, 200);
    assert.equal(subscription.result.body.received, true);

    const invalid = response();
    await asaasWebhookHandler({
      headers: { 'asaas-access-token': 'token-xnamai-webhook-000000000000' },
      body: { id: 'evt_broken' },
    }, invalid);
    assert.equal(invalid.result.status, 400);
  } finally {
    Object.assign(env.asaas, before);
  }
});

test('asaas webhook activates a paid club PIX and ignores repeats', async () => {
  const before = { ...env.asaas };
  env.asaas.webhookToken = 'token-xnamai-webhook-000000000000';
  env.asaas.tironiTechWebhookToken = '';
  const userId = '11111111-1111-4111-8111-111111111111';
  const payload = envelope('PAYMENT_RECEIVED', {
    ...documentedPayment,
    billingType: 'PIX',
    status: 'RECEIVED',
    externalReference: `pix:${userId}:LAUNCH:xnamai`,
  }, 'evt_pix_received_once');
  let calls = 0;
  try {
    const applied = await processAsaasWebhook(env.asaas.webhookToken, payload, async (receivedUserId, paymentId) => {
      calls += 1;
      assert.equal(receivedUserId, userId);
      assert.equal(paymentId, 'pay_080225913252');
      return { paid: true, status: 'RECEIVED' };
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.body.applied, true);
    const duplicate = await processAsaasWebhook(env.asaas.webhookToken, payload, async () => {
      calls += 1;
      return { paid: true, status: 'RECEIVED' };
    });
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(calls, 1);

    const overdue = await processAsaasWebhook(
      env.asaas.webhookToken,
      envelope('PAYMENT_OVERDUE', payload.payment, 'evt_pix_overdue'),
      async () => { throw new Error('não deveria confirmar PIX vencido'); },
    );
    assert.equal(overdue.status, 200);
    assert.equal(overdue.body.ignored, 'event_ignored');

    const mismatch = await processAsaasWebhook(
      env.asaas.webhookToken,
      envelope('PAYMENT_CONFIRMED', payload.payment, 'evt_pix_amount'),
      async () => { throw new Error('O valor do PIX não confere com o plano.'); },
    );
    assert.equal(mismatch.status, 200);
    assert.equal(mismatch.body.ignored, 'amount_mismatch');
  } finally {
    Object.assign(env.asaas, before);
  }
});

test('asaas webhook confirms a Tironi Tech payment-link PIX and ignores other links', async () => {
  const before = { ...env.asaas };
  env.asaas.webhookToken = 'token-xnamai-webhook-000000000000';
  let confirmed = 0;
  try {
    const linked = await processAsaasWebhook(
      env.asaas.webhookToken,
      envelope('PAYMENT_RECEIVED', {
        ...documentedPayment,
        id: 'pay_tironi_link',
        billingType: 'PIX',
        paymentLink: 'abss5rfg4vf41yac',
        externalReference: null,
      }, 'evt_tironi_link'),
      async () => { throw new Error('QR PIX não deveria ser usado'); },
      async (paymentId) => {
        confirmed += 1;
        assert.equal(paymentId, 'pay_tironi_link');
        return { applied: true };
      },
    );
    assert.equal(linked.status, 200);
    assert.equal(linked.body.applied, true);
    assert.equal(confirmed, 1);

    const other = await processAsaasWebhook(
      env.asaas.webhookToken,
      envelope('PAYMENT_RECEIVED', documentedPayment, 'evt_other_link'),
      async () => { throw new Error('QR PIX não deveria ser usado'); },
      async () => { throw new Error('outro link não deveria consultar a Tironi Tech'); },
    );
    assert.equal(other.status, 200);
    assert.equal(other.body.ignored, 'not_club_pix');
  } finally {
    Object.assign(env.asaas, before);
  }
});
});
