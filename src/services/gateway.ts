import { Subscription } from '../entities/Subscription';

export function isAsaasMembership(subscription?: Pick<Subscription, 'provider'> | null) {
  return subscription?.provider === 'asaas';
}

export function isStripeGatewayId(subscription?: Pick<Subscription, 'provider' | 'gatewaySubscriptionId'> | null) {
  return Boolean(subscription?.gatewaySubscriptionId) && !isAsaasMembership(subscription);
}
