const { test } = require('node:test');
const assert = require('node:assert/strict');
const { indexStripeSubscriptions, stripeDeskForMember, applyStripeDesk } = require('../dist/services/stripe-desk');

const plans = [{
  id: 'plan_launch',
  code: 'LAUNCH',
  name: 'Plano Basic',
  monthlyPriceCents: 14997,
  stripePriceId: 'price_launch',
}];

function subscription(overrides = {}) {
  return {
    id: 'sub_araujo',
    status: 'active',
    created: 1756939980,
    start_date: 1756939980,
    metadata: { userId: 'usuario-antigo', planId: 'plano-antigo' },
    customer: {
      id: 'cus_VCAeyQTFk8YSzz',
      email: 'rjunior.ads@gmail.com',
      metadata: { userId: 'usuario-antigo' },
    },
    items: {
      data: [{
        quantity: 1,
        current_period_start: 1765320840,
        current_period_end: 1767400000,
        price: { id: 'price_launch', nickname: 'Plano Lançamento', unit_amount: 14997 },
      }],
    },
    default_payment_method: { type: 'card', card: { brand: 'visa', last4: '4242' } },
    ...overrides,
  };
}

test('an active Stripe subscription shows on the club account with the same email', () => {
  const match = stripeDeskForMember(indexStripeSubscriptions([subscription()]), {
    id: 'conta-atual',
    email: 'RJunior.ads@gmail.com',
    stripeCustomerId: null,
  }, plans);
  assert.equal(match.signed, true);
  assert.equal(match.subscription.active, true);
  assert.equal(match.subscription.status, 'ACTIVE');
  assert.equal(match.subscription.plan.name, 'Plano Basic');
  assert.equal(match.subscription.plan.monthlyPriceCents, 14997);
  assert.equal(match.subscription.renewed, true);
  assert.equal(match.paymentMethod.cardLastFour, '4242');

  const shown = applyStripeDesk({ subscription: null, paymentMethod: null, boleto: false }, match);
  assert.equal(shown.subscription.plan.code, 'LAUNCH');
  assert.equal(shown.paymentMethod.type, 'CREDIT_CARD');
});

test('the Stripe customer id is used when the club email differs', () => {
  const match = stripeDeskForMember(indexStripeSubscriptions([subscription()]), {
    id: 'conta-atual',
    email: 'outro@example.com',
    stripeCustomerId: 'cus_VCAeyQTFk8YSzz',
  }, plans);
  assert.equal(match.subscription.id, 'sub_araujo');
});

test('an active subscription wins over an older canceled one on the same email', () => {
  const index = indexStripeSubscriptions([
    subscription({ id: 'sub_old', status: 'canceled', created: 100 }),
    subscription(),
  ]);
  const match = stripeDeskForMember(index, { email: 'rjunior.ads@gmail.com' }, plans);
  assert.equal(match.subscription.id, 'sub_araujo');
  assert.equal(match.subscription.status, 'ACTIVE');
});

test('past due stays visible and an incomplete checkout stays hidden', () => {
  const index = indexStripeSubscriptions([
    subscription({ id: 'sub_due', status: 'past_due' }),
    subscription({ id: 'sub_open', status: 'incomplete', customer: { id: 'cus_other', email: 'novo@example.com' } }),
  ]);
  const due = stripeDeskForMember(index, { email: 'rjunior.ads@gmail.com' }, plans);
  assert.equal(due.subscription.status, 'PAST_DUE');
  assert.equal(due.subscription.active, false);
  assert.equal(stripeDeskForMember(index, { email: 'novo@example.com' }, plans), null);
});

test('a local active subscription is kept when Stripe is also active', () => {
  const match = stripeDeskForMember(indexStripeSubscriptions([subscription()]), {
    email: 'rjunior.ads@gmail.com',
  }, plans);
  const local = { id: 'local', status: 'ACTIVE', active: true, plan: { name: 'Plano Basic' } };
  const shown = applyStripeDesk({ subscription: local }, match);
  assert.equal(shown.subscription, local);
});
