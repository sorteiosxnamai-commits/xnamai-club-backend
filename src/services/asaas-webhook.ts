import { createHash, timingSafeEqual } from 'crypto';
import { env } from '../config/env';
import { persistAsaasPayment } from './asaas-membership';
import { confirmAsaasPixPayment, confirmTironiLinkPayment, parsePixReference } from './asaas-pix';
import { tironiPixPlan } from '../config/club-pricing';

/** Eventos em que o saldo da cobrança já foi pago, no vocabulário da Asaas. */
const PAID_EVENTS = new Set([
  'PAYMENT_CONFIRMED',
  'PAYMENT_RECEIVED',
  'PAYMENT_DUNNING_RECEIVED',
]);

const PAID_STATUSES = new Set(['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH', 'DUNNING_RECEIVED']);

export type AsaasWebhookPayment = {
  id: string;
  customer: string | null;
  subscription: string | null;
  billingType: string | null;
  status: string | null;
  externalReference: string | null;
  paymentLink: string | null;
  value: number | null;
};

/** Envelope documentado: id, event, dateCreated e o recurso (payment, subscription, …). */
export type AsaasWebhookEvent = {
  id: string;
  event: string;
  dateCreated: string | null;
  accountId: string | null;
  payment: AsaasWebhookPayment | null;
};

type ConfirmPix = (userId: string, paymentId: string) => Promise<{ paid: boolean; status?: string | null }>;
type ConfirmLink = (paymentId: string) => Promise<{ applied: boolean; reason?: string }>;
type PersistPayment = (paymentId: string) => Promise<{ applied: boolean; reason?: string }>;

export type AsaasWebhookResult = {
  status: number;
  body: {
    received?: boolean;
    duplicate?: boolean;
    applied?: boolean;
    ignored?: string;
    message?: string;
  };
};

const processedEventIds = new Set<string>();
let warnedApiKeyAsToken = false;

function text(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function eventId(value: unknown) {
  const id = text(value);
  if (!id || id.length > 255 || /\s/.test(id)) return null;
  return id;
}

function sameSecret(left: string, right: string) {
  const a = createHash('sha256').update(left).digest();
  const b = createHash('sha256').update(right).digest();
  return timingSafeEqual(a, b);
}

function webhookTokens() {
  const apiKeys = new Set([env.asaas.apiKey, env.asaas.tironiTechApiKey].filter(Boolean));
  const configured = [env.asaas.webhookToken, env.asaas.tironiTechWebhookToken].map((token) => token.trim()).filter(Boolean);
  const tokens = configured.filter((token) => !apiKeys.has(token));
  if (tokens.length !== configured.length && !warnedApiKeyAsToken) {
    warnedApiKeyAsToken = true;
    console.warn('Asaas: o token do webhook não pode ser a chave de API. Cadastre um authToken próprio.');
  }
  return tokens;
}

function asaasAccessTokenValid(header: string | string[] | undefined) {
  const presented = text(Array.isArray(header) ? header[0] : header);
  const tokens = webhookTokens();
  if (!presented || tokens.length === 0) return false;
  let valid = false;
  for (const token of tokens) {
    if (sameSecret(presented, token)) valid = true;
  }
  return valid;
}

export function parseAsaasWebhookEvent(body: unknown): AsaasWebhookEvent | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const id = eventId(record.id);
  const event = text(record.event);
  if (!id || !event || !/^[A-Za-z][A-Za-z0-9_]{1,79}$/.test(event)) return null;
  const dateCreated = text(record.dateCreated);
  const account = record.account;
  const accountId = account && typeof account === 'object' && !Array.isArray(account)
    ? text((account as Record<string, unknown>).id)
    : null;
  return {
    id,
    event,
    dateCreated,
    accountId,
    payment: paymentFrom(record.payment),
  };
}

function paymentFrom(value: unknown): AsaasWebhookPayment | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const payment = value as Record<string, unknown>;
  const id = eventId(payment.id);
  if (!id?.startsWith('pay_')) return null;
  return {
    id,
    customer: text(payment.customer),
    subscription: text(payment.subscription),
    billingType: text(payment.billingType),
    status: text(payment.status),
    externalReference: text(payment.externalReference),
    paymentLink: text(payment.paymentLink),
    value: typeof payment.value === 'number' && Number.isFinite(payment.value) ? payment.value : null,
  };
}

function remember(id: string) {
  processedEventIds.add(id);
  if (processedEventIds.size <= 2000) return;
  const oldest = processedEventIds.values().next().value;
  if (oldest) processedEventIds.delete(oldest);
}

function permanentReason(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('não confere com o plano')) return 'amount_mismatch';
  if (message.includes('já possui uma assinatura ativa')) return 'already_subscribed';
  if (message.includes('Plano do PIX não encontrado')) return 'plan_missing';
  if (message.includes('não pertence')) return 'foreign_charge';
  return null;
}

export async function processAsaasWebhook(
  accessToken: string | string[] | undefined,
  body: unknown,
  confirm: ConfirmPix = confirmAsaasPixPayment,
  confirmLink: ConfirmLink = confirmTironiLinkPayment,
  persistPayment: PersistPayment = persistAsaasPayment,
): Promise<AsaasWebhookResult> {
  if (webhookTokens().length === 0) {
    return { status: 503, body: { message: 'Webhook Asaas sem token configurado.' } };
  }
  if (!asaasAccessTokenValid(accessToken)) {
    return { status: 401, body: { message: 'Token do webhook Asaas inválido.' } };
  }

  const event = parseAsaasWebhookEvent(body);
  if (!event) return { status: 400, body: { message: 'Payload do webhook Asaas inválido.' } };
  if (processedEventIds.has(event.id)) return { status: 200, body: { received: true, duplicate: true } };

  const reference = parsePixReference(event.payment?.externalReference);
  const paidEvent = PAID_EVENTS.has(event.event);
  const status = event.payment?.status;
  const paidStatus = !status || PAID_STATUSES.has(status);
  if (!paidEvent || !event.payment || !paidStatus) {
    remember(event.id);
    const ignored = paidEvent && reference && !paidStatus ? 'status_mismatch' : 'event_ignored';
    return { status: 200, body: { received: true, ignored } };
  }

  if (!reference) {
    if (tironiPixPlan(event.payment.paymentLink)) {
      const linked = await confirmLink(event.payment.id);
      if (!linked.applied && linked.reason === 'retry') throw new Error('PIX da Tironi Tech ainda não confirmado.');
      remember(event.id);
      if (linked.applied) return { status: 200, body: { received: true, applied: true } };
      return { status: 200, body: { received: true, ignored: linked.reason ?? 'not_club_pix' } };
    }
    try {
      const persisted = await persistPayment(event.payment.id);
      remember(event.id);
      if (persisted.applied) return { status: 200, body: { received: true, applied: true } };
      const ignored = persisted.reason === 'unmatched_customer' ? 'unmatched_customer' : 'not_club_pix';
      return { status: 200, body: { received: true, ignored } };
    } catch (error) {
      console.error('Falha ao gravar assinatura Asaas pelo webhook:', error);
      throw error;
    }
  }

  try {
    const result = await confirm(reference.userId, event.payment.id);
    if (!result.paid) throw new Error('Cobrança PIX ainda não consta como recebida na Asaas.');
    remember(event.id);
    return { status: 200, body: { received: true, applied: true } };
  } catch (error) {
    const reason = permanentReason(error);
    if (!reason) throw error;
    console.warn(`Asaas webhook ${event.id} ${event.event}: ${reason}`);
    return { status: 200, body: { received: true, ignored: reason } };
  }
}
