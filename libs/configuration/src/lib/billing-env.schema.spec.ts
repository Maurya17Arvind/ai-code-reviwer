import { BillingEnvSchema, resolveBillingSettings } from './billing-env.schema';
import { loadEnv } from './load-env';

const FULL = {
  STRIPE_SECRET_KEY: 'sk_test_51abcDEF',
  STRIPE_WEBHOOK_SECRET: 'whsec_abc123',
  STRIPE_PRICE_TEAM_MONTHLY: 'price_teamM',
  STRIPE_PRICE_TEAM_ANNUAL: 'price_teamY',
  STRIPE_PRICE_BUSINESS_MONTHLY: 'price_bizM',
};

describe('billing settings', () => {
  it('is off without a secret key, with safe defaults', () => {
    const env = loadEnv(BillingEnvSchema, {});
    expect(env).toMatchObject({
      STRIPE_API_BASE_URL: 'https://api.stripe.com',
      BILLING_TRIAL_DAYS: 14,
      BILLING_GRACE_DAYS: 7,
    });
    expect(resolveBillingSettings(env)).toBeNull();
  });

  it('resolves a complete configuration; annual prices are optional', () => {
    expect(resolveBillingSettings(BillingEnvSchema.parse(FULL))).toEqual({
      secretKey: 'sk_test_51abcDEF',
      webhookSecret: 'whsec_abc123',
      apiBaseUrl: 'https://api.stripe.com',
      prices: { team: { monthly: 'price_teamM', annual: 'price_teamY' }, business: { monthly: 'price_bizM' } },
      trialDays: 14,
      graceDays: 7,
      livemode: false,
    });
  });

  it('refuses partial configurations without echoing secrets', () => {
    const noWebhook = BillingEnvSchema.parse({ ...FULL, STRIPE_WEBHOOK_SECRET: undefined });
    expect(() => resolveBillingSettings(noWebhook)).toThrow('set STRIPE_WEBHOOK_SECRET');
    const strayPrice = BillingEnvSchema.parse({ STRIPE_PRICE_TEAM_MONTHLY: 'price_x' });
    expect(() => resolveBillingSettings(strayPrice)).toThrow(/STRIPE_SECRET_KEY is not/);
    const duplicate = BillingEnvSchema.parse({ ...FULL, STRIPE_PRICE_BUSINESS_MONTHLY: 'price_teamM' });
    expect(() => resolveBillingSettings(duplicate)).toThrow('different price');
    try {
      resolveBillingSettings(BillingEnvSchema.parse({ ...FULL, STRIPE_PRICE_TEAM_MONTHLY: undefined }));
    } catch (error) {
      expect((error as Error).message).not.toContain('sk_test_51abcDEF');
    }
  });

  it('rejects values that are not Stripe identifiers (e.g. a publishable key)', () => {
    expect(BillingEnvSchema.safeParse({ STRIPE_SECRET_KEY: 'pk_test_123' }).success).toBe(false);
    expect(BillingEnvSchema.safeParse({ STRIPE_PRICE_TEAM_MONTHLY: 'prod_123' }).success).toBe(false);
    expect(BillingEnvSchema.safeParse({ STRIPE_WEBHOOK_SECRET: 'secret' }).success).toBe(false);
    expect(BillingEnvSchema.safeParse({ BILLING_GRACE_DAYS: '90' }).success).toBe(false);
  });

  it('marks live keys', () => {
    expect(
      resolveBillingSettings(BillingEnvSchema.parse({ ...FULL, STRIPE_SECRET_KEY: 'rk_live_abc' }))?.livemode,
    ).toBe(true);
  });
});
