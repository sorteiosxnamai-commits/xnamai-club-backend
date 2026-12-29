import { requireBusinessRegistration } from '../middleware/business-registration';
import { Router } from 'express';
import { z } from 'zod';
import Stripe from 'stripe';
import { AppDataSource } from '../config/data-source';
import { env } from '../config/env';
import { requireStripe } from '../config/stripe';
import { requireAuth, requireRole } from '../middleware/auth';
import { Plan } from '../entities/Plan';
import { User, UserRole } from '../entities/User';
import { Subscription, SubscriptionStatus } from '../entities/Subscription';
import { PaymentMethod, PaymentMethodType } from '../entities/PaymentMethod';
import { clubOffer } from '../config/club-pricing';
import { reservePrioritySeat, releasePrioritySeat } from '../services/priority-capacity';
import { confirmAsaasPixPayment, createAsaasPixQr } from '../services/asaas-pix';
import { cancelAsaasMembership, syncUserAsaasMembership } from '../services/asaas-membership';
import { isAsaasMembership, isStripeGatewayId } from '../services/gateway';
import { applyOneTimePixPayment, applySetupPaymentMethod, auditSubscription, enforceSingleActiveStripeSubscription, expireOpenSubscriptionCheckouts, findBlockingStripeSubscription, PAYMENT_METHOD_UPDATE_PURPOSE, PIX_MONTH_PURPOSE, recordStripeInvoice, syncStripeInvoices, upsertLocalSubscription } from '../services/stripe-billing';

export const subscriptionsRouter = Router();
subscriptionsRouter.use(requireAuth, requireRole(UserRole.CUSTOMER));

function paymentInProgress(row: Subscription, code: 'LAUNCH' | 'PRIORITY') {
  if (row.status === SubscriptionStatus.CANCELLED) return false;
  const open = row.status === SubscriptionStatus.PENDING
    || Boolean(row.currentPeriodEnd && new Date(row.currentPeriodEnd).getTime() > Date.now())
    || (row.status === SubscriptionStatus.ACTIVE && !row.currentPeriodEnd)
    || Boolean(row.gatewaySubscriptionId);
  if (!open) return false;
  // PIX Basic has no Stripe subscription. Paying Fast Pass replaces that month instead of opening a second contract.
  if (code === 'PRIORITY' && row.plan?.code === 'LAUNCH' && (!row.gatewaySubscriptionId || isAsaasMembership(row))) return false;
  return true;
}

function pixErrorStatus(error: unknown) {
  const message = error instanceof Error ? error.message : 'Não foi possível concluir o PIX.';
  const status = /não está configurada|CNPJ|não confere|não pertence|não encontrada|Plano/.test(message) ? 400 : 502;
  return { status, message };
}

subscriptionsRouter.post('/payment-link', requireBusinessRegistration, async (req, res, next) => {
  const parsed = z.object({ code: z.enum(['LAUNCH', 'PRIORITY']), method: z.enum(['CREDIT_CARD', 'BOLETO', 'PIX']) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ message: 'Plano ou forma de pagamento inválidos.' });
  try {
    const plan = await AppDataSource.getRepository(Plan).findOneBy({ code: parsed.data.code, active: true });
    if (!plan) return res.status(400).json({ message: 'Plano indisponível.' });
    const subscriptions = await AppDataSource.getRepository(Subscription).find({ where: { user: { id: req.auth!.sub } } });
    if (subscriptions.some((row) => paymentInProgress(row, parsed.data.code))) {
      return res.status(409).json({ message: 'Você já possui uma assinatura em andamento. Fale com o atendimento antes de pagar novamente.' });
    }
    if (plan.code === 'PRIORITY') {
      try { await reservePrioritySeat(req.auth!.sub); }
      catch (error) { return res.status(409).json({ message: (error as Error).message }); }
    }
    const offer = clubOffer(plan.code);
    const method = parsed.data.method;
    const url = method === 'CREDIT_CARD' ? offer.cardUrl : method === 'PIX' ? offer.pixUrl : offer.boletoUrl;
    const amountCents = method === 'CREDIT_CARD' ? offer.card : method === 'PIX' ? offer.pix : offer.boleto;
    return res.json({ url, amountCents });
  } catch (error) { next(error); }
});

subscriptionsRouter.post('/pix', requireBusinessRegistration, async (req, res) => {
  const parsed = z.object({ code: z.enum(['LAUNCH', 'PRIORITY']) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ message: 'Plano inválido.' });
  const plan = await AppDataSource.getRepository(Plan).findOneBy({ code: parsed.data.code, active: true });
  if (!plan) return res.status(400).json({ message: 'Plano indisponível.' });
  const user = await AppDataSource.getRepository(User).findOneBy({ id: req.auth!.sub });
  if (!user) return res.status(401).json({ message: 'Sessão inválida.' });
  const subscriptions = await AppDataSource.getRepository(Subscription).find({ where: { user: { id: user.id } } });
  if (subscriptions.some((row) => paymentInProgress(row, parsed.data.code))) {
    return res.status(409).json({ message: 'Você já possui uma assinatura em andamento. Fale com o atendimento antes de pagar novamente.' });
  }
  let reservationId: string | null = null;
  if (plan.code === 'PRIORITY') {
    try { reservationId = await reservePrioritySeat(user.id); }
    catch (error) { return res.status(409).json({ message: (error as Error).message }); }
  }
  try {
    return res.json(await createAsaasPixQr(user, parsed.data.code));
  } catch (error) {
    if (reservationId) await releasePrioritySeat(reservationId).catch(() => undefined);
    const failure = pixErrorStatus(error);
    return res.status(failure.status).json({ message: failure.message });
  }
});

subscriptionsRouter.post('/pix/:paymentId/confirm', async (req, res) => {
  const paymentId = z.string().min(1).max(80).safeParse(req.params.paymentId);
  if (!paymentId.success) return res.status(400).json({ message: 'Cobrança PIX inválida.' });
  try {
    const result = await confirmAsaasPixPayment(req.auth!.sub, paymentId.data);
    return res.json({
      paid: result.paid,
      status: result.status ?? null,
      validUntil: result.validUntil ?? null,
    });
  } catch (error) {
    const failure = pixErrorStatus(error);
    return res.status(failure.status).json({ message: failure.message });
  }
});

function nextCalendarMonth(from = new Date()) {
  const next = new Date(from);
  next.setMonth(next.getMonth() + 1);
  return next;
}

async function getOrCreateStripeCustomer(user: User) {
  const stripe = requireStripe();
  const userRepo = AppDataSource.getRepository(User);

  if (user.stripeCustomerId) {
    try {
      const existing = await stripe.customers.retrieve(user.stripeCustomerId);
      if (!('deleted' in existing && existing.deleted)) {
        return user.stripeCustomerId;
      }
    } catch (error) {
      console.warn(`Stripe customer ${user.stripeCustomerId} inválido para ${user.email}. Recriando.`, error);
    }
    user.stripeCustomerId = null;
  }

  const customer = await stripe.customers.create({
    email: user.email,
    name: user.companyName || user.name,
    address: user.city || user.state
      ? { city: user.city || undefined, state: user.state || undefined, country: 'BR' }
      : undefined,
    metadata: {
      userId: user.id,
      document: user.document || '',
      city: user.city || '',
      state: user.state || '',
    },
  });
  user.stripeCustomerId = customer.id;
  await userRepo.save(user);
  return customer.id;
}

const checkoutSchema = z.object({
  planId: z.string().uuid(),
  paymentMethodType: z.enum(['CREDIT_CARD', 'PIX_RECURRING']).optional().default('CREDIT_CARD'),
  replaceBoleto: z.boolean().optional().default(false),
});

const upgradeSchema = z.object({
  planId: z.string().uuid(),
});

function pixCheckoutUnavailableMessage(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error);
  if (/pix|excluded_payment_method|payment_method_options|no valid payment method|invalid payment method/i.test(raw)) {
    return 'PIX não está habilitado nesta conta Stripe. Ative PIX no Dashboard. Enquanto isso, use cartão.';
  }
  return raw || 'Falha ao criar checkout Stripe.';
}

function stripePaymentMethodType(pm: Stripe.Subscription['default_payment_method'], fallback: PaymentMethodType) {
  const type = typeof pm === 'object' && pm ? pm.type : undefined;
  if (type === 'pix') return PaymentMethodType.PIX_RECURRING;
  if (type === 'boleto') return PaymentMethodType.BOLETO;
  if (type === 'card') return PaymentMethodType.CREDIT_CARD;
  return fallback;
}

subscriptionsRouter.post('/checkout', requireBusinessRegistration, async (req, res) => {
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ message: 'Dados inválidos.', issues: parsed.error.flatten() });

  const { planId, paymentMethodType, replaceBoleto } = parsed.data;
  let priorityLease: string | null = null;
  try {
    const stripe = requireStripe();
    const user = await AppDataSource.getRepository(User).findOneByOrFail({ id: req.auth!.sub });
    const plan = await AppDataSource.getRepository(Plan).findOne({ where: { id: planId, active: true } });
    if (!plan || plan.monthlyPriceCents == null) {
      return res.status(400).json({ message: 'Plano indisponível para assinatura Stripe.' });
    }

    let existing = await AppDataSource.getRepository(Subscription).findOne({
      where: { user: { id: user.id }, status: SubscriptionStatus.ACTIVE },
      order: { createdAt: 'DESC' },
    });
    const method = await AppDataSource.getRepository(PaymentMethod).findOne({
      where: { user: { id: user.id }, active: true }, order: { createdAt: 'DESC' },
    });
    const boletoToReplace = replaceBoleto && paymentMethodType === 'PIX_RECURRING' && method?.type === PaymentMethodType.BOLETO
      ? await AppDataSource.getRepository(Subscription).findOne({ where: { user: { id: user.id } }, order: { createdAt: 'DESC' } })
      : null;
    if (isStripeGatewayId(existing)) {
      const current = await stripe.subscriptions.retrieve(existing!.gatewaySubscriptionId!, { expand: ['default_payment_method', 'latest_invoice'] });
      existing = await upsertLocalSubscription({ user, plan: existing!.plan, stripeSubscription: current });
      if (existing.status === SubscriptionStatus.CANCELLED) existing = null;
    }
    if (isStripeGatewayId(existing) && boletoToReplace?.id !== existing?.id) {
      return res.status(409).json({ message: 'O usuário já possui uma assinatura ativa.' });
    }
    if (isAsaasMembership(existing) && existing?.status === SubscriptionStatus.ACTIVE && boletoToReplace?.id !== existing.id) {
      return res.status(409).json({ message: 'O usuário já possui uma assinatura ativa.' });
    }
    const pixCovered = method?.type === PaymentMethodType.PIX_RECURRING && Boolean(existing?.currentPeriodEnd && new Date(existing.currentPeriodEnd).getTime() > Date.now());
    if (paymentMethodType !== 'PIX_RECURRING' && pixCovered) {
      return res.status(409).json({ message: 'O PIX deste mês ainda está válido. O cartão fica disponível depois do vencimento.' });
    }

    const customerId = boletoToReplace?.gatewayCustomerId || await getOrCreateStripeCustomer(user);
    if (paymentMethodType !== 'PIX_RECURRING') {
      const blocking = await findBlockingStripeSubscription(customerId);
      if (blocking) {
        try {
          await upsertLocalSubscription({ user, plan, stripeSubscription: blocking });
        } catch (error) {
          console.error(`Falha ao sincronizar assinatura Stripe existente ${blocking.id}:`, error);
        }
        return res.status(409).json({ message: 'O usuário já possui uma assinatura ativa.' });
      }
      await expireOpenSubscriptionCheckouts(customerId);
    }

    if (paymentMethodType === 'PIX_RECURRING') {
      if (plan.monthlyPriceCents == null) {
        return res.status(400).json({ message: 'Plano indisponível para pagamento PIX.' });
      }
      if (plan.code === 'PRIORITY') { priorityLease = await reservePrioritySeat(user.id); }
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
        customer: customerId,
        client_reference_id: user.id,
        locale: 'pt-BR',
        success_url: `${env.frontendUrl}/confirmacao?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${env.frontendUrl}/${replaceBoleto ? 'app' : 'checkout'}`,
        payment_method_types: ['pix'],
        line_items: [{
          quantity: 1,
          price_data: {
            currency: 'brl',
            unit_amount: clubOffer(plan.code).pix,
            product_data: { name: `${plan.name} — 1 mês` },
          },
        }],
        metadata: {
          userId: user.id,
          planId: plan.id,
          paymentMethodType,
          purpose: PIX_MONTH_PURPOSE,
          ...(boletoToReplace?.gatewaySubscriptionId ? { replacesBoletoSubscriptionId: boletoToReplace.id } : {}),
        },
        payment_intent_data: {
          metadata: {
            userId: user.id,
            planId: plan.id,
            paymentMethodType,
            purpose: PIX_MONTH_PURPOSE,
          },
        },
      });
      if (!session.payment_method_types?.includes('pix')) {
        if (session.id) {
          try { await stripe.checkout.sessions.expire(session.id); } catch { /* sessão órfã sem PIX */ }
        }
        return res.status(400).json({
          message: 'PIX não está habilitado nesta conta Stripe. Ative PIX no Dashboard. Enquanto isso, use cartão.',
        });
      }
      return res.json({
        url: session.url,
        nextBillingDate: nextCalendarMonth().toISOString(),
      });
    }

    if (!plan.stripePriceId) {
      return res.status(400).json({ message: 'Plano indisponível para assinatura Stripe.' });
    }

    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      mode: 'subscription',
      expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
      customer: customerId,
      client_reference_id: user.id,
      locale: 'pt-BR',
      success_url: `${env.frontendUrl}/confirmacao?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.frontendUrl}/checkout`,
      line_items: [{ price: plan.stripePriceId, quantity: 1 }],
      subscription_data: {
        metadata: { userId: user.id, planId: plan.id, paymentMethodType },
      },
      metadata: { userId: user.id, planId: plan.id, paymentMethodType },
    };

    if (plan.code === 'PRIORITY') { priorityLease = await reservePrioritySeat(user.id); }
    const session = await stripe.checkout.sessions.create(sessionParams);

    res.json({
      url: session.url,
      nextBillingDate: nextCalendarMonth().toISOString(),
    });
  } catch (error) {
    if (priorityLease) await releasePrioritySeat(priorityLease).catch(() => {});
    console.error('Falha no checkout Stripe:', error);
    const message = paymentMethodType === 'PIX_RECURRING'
      ? pixCheckoutUnavailableMessage(error)
      : error instanceof Error ? error.message : 'Falha ao criar checkout Stripe.';
    return res.status(400).json({ message });
  }
});

subscriptionsRouter.get('/confirm', async (req, res) => {
  const sessionId = z.string().startsWith('cs_').safeParse(req.query.sessionId);
  if (!sessionId.success) return res.status(400).json({ message: 'Sessão Stripe inválida.' });

  const stripe = requireStripe();
  const session = await stripe.checkout.sessions.retrieve(sessionId.data, {
    expand: ['subscription', 'subscription.default_payment_method'],
  });
  if (session.metadata?.userId !== req.auth!.sub) {
    return res.status(403).json({ message: 'Sessão não pertence a este usuário.' });
  }
  if (session.status !== 'complete') {
    return res.status(402).json({ message: 'Pagamento ainda não confirmado.' });
  }

  if (session.metadata?.purpose === PIX_MONTH_PURPOSE) {
    try {
      const subscription = await applyOneTimePixPayment(session);
      if (!subscription) return res.status(400).json({ message: 'Esta sessão não é um PIX mensal.' });
      return res.json({
        subscription,
        nextBillingDate: subscription.currentPeriodEnd,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Não foi possível confirmar o PIX.';
      const status = message === 'Pagamento PIX ainda não confirmado.' ? 402 : 400;
      return res.status(status).json({ message });
    }
  }

  const planId = session.metadata?.planId;
  if (!planId) return res.status(400).json({ message: 'Sessão sem plano.' });
  const user = await AppDataSource.getRepository(User).findOneByOrFail({ id: req.auth!.sub });
  const plan = await AppDataSource.getRepository(Plan).findOneByOrFail({ id: planId });
  const confirmed = session.subscription as Stripe.Subscription;
  const stripeSubscription = await enforceSingleActiveStripeSubscription(confirmed);
  const pm = stripeSubscription.default_payment_method;
  const card = typeof pm === 'object' && pm && 'card' in pm ? pm.card : undefined;
  const requestedType = session.metadata?.paymentMethodType === 'PIX_RECURRING'
    ? PaymentMethodType.PIX_RECURRING
    : PaymentMethodType.CREDIT_CARD;

  const subscription = await upsertLocalSubscription({
    user,
    plan,
    stripeSubscription,
    paymentMethod: {
      stripeId: typeof pm === 'string' ? pm : pm?.id,
      brand: card?.brand,
      last4: card?.last4,
      type: stripePaymentMethodType(pm, requestedType),
    },
  });
  await syncStripeInvoices(subscription);
  await auditSubscription(user.id, subscription.id, 'SUBSCRIPTION_CREATED');

  res.json({
    subscription,
    nextBillingDate: subscription.currentPeriodEnd,
  });
});

subscriptionsRouter.post('/payment-method', async (req, res) => {
  try {
    const user = await AppDataSource.getRepository(User).findOneByOrFail({ id: req.auth!.sub });
    const subscription = await AppDataSource.getRepository(Subscription).findOne({
      where: { user: { id: user.id } },
      order: { createdAt: 'DESC' },
    });
    if (!subscription) return res.status(404).json({ message: 'Nenhuma assinatura encontrada.' });
    if (subscription.status === SubscriptionStatus.CANCELLED) {
      return res.status(409).json({ message: 'Assinatura cancelada. Para usar outro cartão, assine novamente.' });
    }

    if (!isStripeGatewayId(subscription)) {
      return res.status(409).json({ message: 'A assinatura atual não está vinculada à Stripe.' });
    }

    const customerId = subscription.gatewayCustomerId || user.stripeCustomerId;
    if (!customerId) {
      return res.status(409).json({ message: 'A assinatura atual não está vinculada à Stripe.' });
    }

    const stripe = requireStripe();
    const session = await stripe.checkout.sessions.create({
      mode: 'setup',
      customer: customerId,
      client_reference_id: user.id,
      locale: 'pt-BR',
      currency: 'brl',
      payment_method_types: ['card'],
      success_url: `${env.frontendUrl}/app?card_session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.frontendUrl}/app`,
      metadata: {
        userId: user.id,
        subscriptionId: subscription.id,
        purpose: PAYMENT_METHOD_UPDATE_PURPOSE,
      },
      setup_intent_data: {
        metadata: {
          userId: user.id,
          subscriptionId: subscription.id,
        },
      },
    });
    if (!session.url) return res.status(400).json({ message: 'A Stripe não devolveu a página para trocar o cartão.' });
    res.json({ url: session.url });
  } catch (error) {
    console.error('Falha ao abrir troca de cartão:', error);
    const raw = error instanceof Error ? error.message : '';
    const message = /STRIPE_SECRET_KEY/i.test(raw)
      ? 'A troca de cartão está indisponível no momento. Tente novamente mais tarde.'
      : raw || 'Não foi possível abrir a troca de cartão.';
    return res.status(400).json({ message });
  }
});

subscriptionsRouter.get('/payment-method/confirm', async (req, res) => {
  const sessionId = z.string().startsWith('cs_').safeParse(req.query.sessionId);
  if (!sessionId.success) return res.status(400).json({ message: 'Sessão Stripe inválida.' });

  try {
    const stripe = requireStripe();
    const session = await stripe.checkout.sessions.retrieve(sessionId.data);
    if (session.metadata?.userId !== req.auth!.sub) {
      return res.status(403).json({ message: 'Sessão não pertence a este usuário.' });
    }
    const result = await applySetupPaymentMethod(session);
    if (!result) return res.status(400).json({ message: 'Esta sessão não é uma troca de cartão.' });
    res.json(result);
  } catch (error) {
    console.error('Falha ao confirmar troca de cartão:', error);
    const raw = error instanceof Error ? error.message : '';
    const message = /STRIPE_SECRET_KEY/i.test(raw)
      ? 'A troca de cartão está indisponível no momento. Tente novamente mais tarde.'
      : raw || 'Não foi possível confirmar o cartão.';
    const status = message === 'Troca de cartão ainda não confirmada.' ? 402 : 400;
    return res.status(status).json({ message });
  }
});

subscriptionsRouter.get('/me', async (req, res) => {
  try {
    await syncUserAsaasMembership(req.auth!.sub);
  } catch (error) {
    console.error('Falha ao gravar a assinatura Asaas do cliente:', error);
  }
  const subscriptions = await AppDataSource.getRepository(Subscription).find({
    where: { user: { id: req.auth!.sub } },
    order: { createdAt: 'DESC' },
  });
  const subscription = subscriptions.find((row) => row.status !== SubscriptionStatus.CANCELLED) ?? subscriptions[0];
  if (!subscription) return res.status(404).json({ message: 'Nenhuma assinatura encontrada.' });
  res.json(subscription);
});

function subscriptionPublicView(subscription: Subscription) {
  return {
    id: subscription.id,
    status: subscription.status,
    startedAt: subscription.startedAt,
    currentPeriodStart: subscription.currentPeriodStart,
    currentPeriodEnd: subscription.currentPeriodEnd,
    cancelledAt: subscription.cancelledAt,
    plan: subscription.plan
      ? {
          id: subscription.plan.id,
          code: subscription.plan.code,
          name: subscription.plan.name,
          monthlyPriceCents: subscription.plan.monthlyPriceCents,
        }
      : null,
  };
}

function isIgnorableStripeCancelError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /no such subscription|already been canceled|subscription is canceled/i.test(message);
}

subscriptionsRouter.post('/upgrade', requireBusinessRegistration, async (req, res) => {
  const parsed = upgradeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ message: 'Plano inválido.', issues: parsed.error.flatten() });

  let priorityLease: string | null = null;
  try {
    const subscriptionRepo = AppDataSource.getRepository(Subscription);
    const subscription = await subscriptionRepo.findOne({
      where: { user: { id: req.auth!.sub }, status: SubscriptionStatus.ACTIVE },
      order: { createdAt: 'DESC' },
    });
    if (!subscription) return res.status(404).json({ message: 'Nenhuma assinatura ativa encontrada.' });

    const targetPlan = await AppDataSource.getRepository(Plan).findOne({
      where: { id: parsed.data.planId, active: true },
    });
    if (!targetPlan || !targetPlan.stripePriceId || targetPlan.monthlyPriceCents == null) {
      return res.status(400).json({ message: 'Plano indisponível para upgrade na Stripe.' });
    }
    if (subscription.plan.code !== 'LAUNCH' || targetPlan.code !== 'PRIORITY') {
      return res.status(409).json({ message: 'Este upgrade não está disponível para a assinatura atual.' });
    }
    if (!isStripeGatewayId(subscription)) {
      return res.status(409).json({ message: 'A assinatura atual não está vinculada à Stripe.' });
    }

    const stripe = requireStripe();
    const current = await stripe.subscriptions.retrieve(subscription.gatewaySubscriptionId!);
    const item = current.items.data[0];
    if (!item) return res.status(409).json({ message: 'A assinatura Stripe não possui um item atualizável.' });

    priorityLease = await reservePrioritySeat(req.auth!.sub);
    const upgraded = await stripe.subscriptions.update(subscription.gatewaySubscriptionId!, {
      items: [{ id: item.id, price: targetPlan.stripePriceId }],
      metadata: {
        ...current.metadata,
        userId: req.auth!.sub,
        planId: targetPlan.id,
      },
      proration_behavior: 'always_invoice',
      payment_behavior: 'error_if_incomplete',
      cancel_at_period_end: false,
      expand: ['default_payment_method', 'latest_invoice'],
    });

    const saved = await upsertLocalSubscription({
      user: subscription.user,
      plan: targetPlan,
      stripeSubscription: upgraded,
    });
    await syncStripeInvoices(saved);
    await auditSubscription(req.auth!.sub, saved.id, 'SUBSCRIPTION_UPGRADED');
    if (priorityLease) await releasePrioritySeat(priorityLease);
    return res.json(subscriptionPublicView(saved));
  } catch (error) {
    if (priorityLease) await releasePrioritySeat(priorityLease).catch(() => {});
    console.error('Falha ao fazer upgrade da assinatura Stripe:', error);
    return res.status(400).json({
      message: 'Não foi possível concluir o upgrade na Stripe. Confira a forma de pagamento e tente novamente.',
    });
  }
});

subscriptionsRouter.post('/:id/resume', async (req, res) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return res.status(404).json({ message: 'Assinatura não encontrada.' });

    const subscription = await AppDataSource.getRepository(Subscription).findOne({
      where: { id: id.data, user: { id: req.auth!.sub } },
    });
    if (!subscription) return res.status(404).json({ message: 'Assinatura não encontrada.' });
    if (subscription.status !== SubscriptionStatus.ACTIVE || !subscription.cancelledAt) {
      return res.status(409).json({ message: 'Esta assinatura não possui cancelamento agendado.' });
    }
    if (isAsaasMembership(subscription)) {
      return res.status(409).json({ message: 'A assinatura Asaas cancelada não pode ser retomada por aqui. Fale com o atendimento.' });
    }
    if (!isStripeGatewayId(subscription)) {
      return res.status(409).json({ message: 'A assinatura atual não está vinculada à Stripe.' });
    }

    const stripe = requireStripe();
    const resumed = await stripe.subscriptions.update(subscription.gatewaySubscriptionId!, {
      cancel_at_period_end: false,
      expand: ['default_payment_method', 'latest_invoice'],
    });
    const saved = await upsertLocalSubscription({
      user: subscription.user,
      plan: subscription.plan,
      stripeSubscription: resumed,
    });
    await auditSubscription(req.auth!.sub, saved.id, 'SUBSCRIPTION_RESUMED');
    return res.json(subscriptionPublicView(saved));
  } catch (error) {
    console.error('Falha ao retomar assinatura Stripe:', error);
    return res.status(400).json({ message: 'Não foi possível retomar a assinatura. Tente novamente.' });
  }
});

subscriptionsRouter.post('/:id/cancel', async (req, res) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return res.status(404).json({ message: 'Assinatura não encontrada.' });

    const repo = AppDataSource.getRepository(Subscription);
    const subscription = await repo.findOne({ where: { id: id.data, user: { id: req.auth!.sub } } });
    if (!subscription) return res.status(404).json({ message: 'Assinatura não encontrada.' });

    if (subscription.status === SubscriptionStatus.CANCELLED) {
      return res.json(subscriptionPublicView(subscription));
    }
    if (subscription.cancelledAt) {
      return res.status(409).json({ message: 'O cancelamento já foi solicitado. O acesso permanece até o fim do período pago.' });
    }

    if (isAsaasMembership(subscription) || (!subscription.gatewaySubscriptionId && !subscription.provider)) {
      try {
        await syncUserAsaasMembership(req.auth!.sub);
      } catch (error) {
        console.error('Falha ao atualizar a assinatura Asaas antes do cancelamento:', error);
      }
      const latest = await repo.findOne({ where: { id: subscription.id }, relations: ['user', 'plan'] });
      if (latest && (isAsaasMembership(latest) || latest.gatewaySubscriptionId)) {
        const cancelled = await cancelAsaasMembership(latest);
        return res.json(subscriptionPublicView(cancelled));
      }
    }

    if (isStripeGatewayId(subscription)) {
      try {
        const stripe = requireStripe();
        const current = await stripe.subscriptions.retrieve(subscription.gatewaySubscriptionId!);
        if (current.status === 'canceled' || current.status === 'incomplete_expired') {
          subscription.status = SubscriptionStatus.CANCELLED;
        } else {
          await stripe.subscriptions.update(subscription.gatewaySubscriptionId!, { cancel_at_period_end: true });
        }
      } catch (error) {
        if (!isIgnorableStripeCancelError(error)) throw error;
        console.warn('Stripe já havia encerrado a assinatura; seguindo com cancelamento local.', error);
        subscription.status = SubscriptionStatus.CANCELLED;
      }
    } else {
      subscription.status = SubscriptionStatus.CANCELLED;
    }
    subscription.cancelledAt = new Date();
    await repo.save(subscription);
    await auditSubscription(req.auth!.sub, subscription.id, 'SUBSCRIPTION_CANCELLED');
    res.json(subscriptionPublicView(subscription));
  } catch (error) {
    console.error('Falha ao cancelar assinatura:', error);
    if (res.headersSent) return;
    return res.status(400).json({ message: 'Não foi possível cancelar a assinatura. Tente novamente.' });
  }
});

export async function applyStripeInvoice(stripeInvoice: Stripe.Invoice) {
  const parent = stripeInvoice as Stripe.Invoice & {
    subscription?: string | Stripe.Subscription | null;
    parent?: { subscription_details?: { subscription?: string } };
  };
  const stripeSubscriptionId = typeof parent.subscription === 'string'
    ? parent.subscription
    : parent.subscription?.id || parent.parent?.subscription_details?.subscription;
  if (!stripeSubscriptionId) return;
  const subscription = await AppDataSource.getRepository(Subscription).findOne({
    where: { gatewaySubscriptionId: stripeSubscriptionId },
  });
  if (!subscription) return;
  await recordStripeInvoice(stripeInvoice, subscription);
}
