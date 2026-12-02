import * as z from 'zod';

const priceId = z.string().regex(/^price_[A-Za-z0-9]+$/, 'must be a Stripe price id (price_…)');

/**
 * Stripe billing (ADR-044). Everything optional: without STRIPE_SECRET_KEY billing is off and operators assign
 * plans (Phase 10). Values are validated for shape only and never echoed.
 */
export const BillingEnvSchema = z.object({
  STRIPE_SECRET_KEY: z
    .string()
    .regex(/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/, 'must be a Stripe secret or restricted key (sk_… / rk_…)')
    .optional(),
  STRIPE_WEBHOOK_SECRET: z
    .string()
    .regex(/^whsec_[A-Za-z0-9+/=]+$/, 'must be a Stripe webhook signing secret (whsec_…)')
    .optional(),
  STRIPE_PRICE_TEAM_MONTHLY: priceId.optional(),
  STRIPE_PRICE_TEAM_ANNUAL: priceId.optional(),
  STRIPE_PRICE_BUSINESS_MONTHLY: priceId.optional(),
  STRIPE_PRICE_BUSINESS_ANNUAL: priceId.optional(),
  /** Only for the fake server in tests; production always talks to api.stripe.com. */
  STRIPE_API_BASE_URL: z.url({ protocol: /^https?$/ }).default('https://api.stripe.com'),
  /** Card-free Team trial for an organization's first checkout; 0 disables trials. */
  BILLING_TRIAL_DAYS: z.coerce.number().int().min(0).max(90).default(14),
  /** Days a past-due subscription keeps its plan before the default plan's limits apply. */
  BILLING_GRACE_DAYS: z.coerce.number().int().min(0).max(60).default(7),
});
export type BillingEnv = z.infer<typeof BillingEnvSchema>;

export interface BillingSettings {
  readonly secretKey: string;
  readonly webhookSecret: string;
  readonly apiBaseUrl: string;
  readonly prices: {
    readonly team: { readonly monthly: string; readonly annual?: string };
    readonly business: { readonly monthly: string; readonly annual?: string };
  };
  readonly trialDays: number;
  readonly graceDays: number;
  readonly livemode: boolean;
}

/** Billing settings, or null when billing is not configured. Throws on partial configuration. */
export function resolveBillingSettings(env: BillingEnv): BillingSettings | null {
  if (!env.STRIPE_SECRET_KEY) {
    const stray = (Object.keys(env) as Array<keyof BillingEnv>).some(
      (k) => k.startsWith('STRIPE_') && k !== 'STRIPE_API_BASE_URL' && env[k] !== undefined,
    );
    if (stray)
      throw new Error('Billing is partially configured: STRIPE_* settings are set but STRIPE_SECRET_KEY is not');
    return null;
  }
  const missing = (
    ['STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_TEAM_MONTHLY', 'STRIPE_PRICE_BUSINESS_MONTHLY'] as const
  ).filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`Billing is partially configured: set ${missing.join(', ')}`);
  const prices = [
    env.STRIPE_PRICE_TEAM_MONTHLY,
    env.STRIPE_PRICE_TEAM_ANNUAL,
    env.STRIPE_PRICE_BUSINESS_MONTHLY,
    env.STRIPE_PRICE_BUSINESS_ANNUAL,
  ].filter((p): p is string => p !== undefined);
  if (new Set(prices).size !== prices.length) throw new Error('Each STRIPE_PRICE_* must be a different price');
  return {
    secretKey: env.STRIPE_SECRET_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET ?? '',
    apiBaseUrl: env.STRIPE_API_BASE_URL.replace(/\/+$/, ''),
    prices: {
      team: {
        monthly: env.STRIPE_PRICE_TEAM_MONTHLY ?? '',
        ...(env.STRIPE_PRICE_TEAM_ANNUAL ? { annual: env.STRIPE_PRICE_TEAM_ANNUAL } : {}),
      },
      business: {
        monthly: env.STRIPE_PRICE_BUSINESS_MONTHLY ?? '',
        ...(env.STRIPE_PRICE_BUSINESS_ANNUAL ? { annual: env.STRIPE_PRICE_BUSINESS_ANNUAL } : {}),
      },
    },
    trialDays: env.BILLING_TRIAL_DAYS,
    graceDays: env.BILLING_GRACE_DAYS,
    livemode: env.STRIPE_SECRET_KEY.includes('_live_'),
  };
}
