import { DEFAULT_PLAN, type PlanId, type SubscriptionStatus } from '@acra/entitlements';
import { type StripeSubscription } from './stripe-client';

export type BillingInterval = 'monthly' | 'annual';

/** Configured Stripe price ids per plan and interval (ADR-044). Annual prices are optional. */
export interface PriceCatalogue {
  readonly team: { readonly monthly: string; readonly annual?: string };
  readonly business: { readonly monthly: string; readonly annual?: string };
}

/** Price id for a paid plan and interval, or null when that combination is not offered. */
export function priceFor(prices: PriceCatalogue, plan: 'team' | 'business', interval: BillingInterval): string | null {
  return prices[plan][interval] ?? null;
}

/** Plan of a Stripe price. An unknown price never grants more than the default plan. */
export function planForPrice(prices: PriceCatalogue, priceId: string): PlanId {
  for (const plan of ['team', 'business'] as const) {
    if (prices[plan].monthly === priceId || prices[plan].annual === priceId) return plan;
  }
  return DEFAULT_PLAN;
}

/**
 * Stripe status → subscription status. `incomplete` (first payment pending) returns null: keep what is stored.
 * Unknown future statuses are treated as canceled, the safe side.
 */
export function mapStripeStatus(status: string): SubscriptionStatus | null {
  switch (status) {
    case 'active':
      return 'ACTIVE';
    case 'trialing':
      return 'TRIALING';
    case 'past_due':
    case 'unpaid':
      return 'PAST_DUE';
    case 'incomplete':
      return null;
    default:
      return 'CANCELED';
  }
}

export interface SubscriptionState {
  readonly plan: PlanId;
  readonly status: SubscriptionStatus | null;
  readonly period: { readonly start: Date; readonly end: Date };
  readonly priceId: string;
  readonly cancelAtPeriodEnd: boolean;
  readonly organizationId: string | null;
}

/** What a retrieved Stripe subscription means for the organization's subscription row. */
export function subscriptionState(prices: PriceCatalogue, subscription: StripeSubscription): SubscriptionState {
  const item = subscription.items.data[0];
  if (!item) throw new Error('Subscription without items');
  return {
    plan: planForPrice(prices, item.price.id),
    status: mapStripeStatus(subscription.status),
    // Since API version 2025-03-31.basil, periods live on subscription items.
    period: { start: new Date(item.current_period_start * 1000), end: new Date(item.current_period_end * 1000) },
    priceId: item.price.id,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    organizationId: subscription.metadata['organization_id'] ?? null,
  };
}
