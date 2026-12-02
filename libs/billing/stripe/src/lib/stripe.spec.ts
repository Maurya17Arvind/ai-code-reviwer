import { FakeStripe, parseStripeForm } from '@acra/testing';
import {
  mapStripeStatus,
  planForPrice,
  priceFor,
  type PriceCatalogue,
  signStripePayload,
  STRIPE_API_VERSION,
  StripeApiError,
  StripeClient,
  StripeSignatureError,
  subscriptionState,
  toStripeForm,
  verifyStripeEvent,
} from '../index';

const PRICES: PriceCatalogue = {
  team: { monthly: 'price_team_m', annual: 'price_team_y' },
  business: { monthly: 'price_biz_m' },
};
const SECRET = 'whsec_test_secret_0123456789';

describe('toStripeForm', () => {
  it('encodes nested objects and arrays with brackets, skipping null and undefined', () => {
    const form = toStripeForm({
      mode: 'subscription',
      line_items: [{ price: 'price_1', quantity: 1 }],
      subscription_data: { metadata: { organization_id: 'org 1&2' }, trial_period_days: undefined },
      skip: null,
    });
    expect(form).toBe(
      'mode=subscription&line_items%5B0%5D%5Bprice%5D=price_1&line_items%5B0%5D%5Bquantity%5D=1' +
        '&subscription_data%5Bmetadata%5D%5Borganization_id%5D=org%201%262',
    );
    expect(parseStripeForm(form)).toEqual({
      mode: 'subscription',
      line_items: { '0': { price: 'price_1', quantity: '1' } },
      subscription_data: { metadata: { organization_id: 'org 1&2' } },
    });
  });
});

describe('verifyStripeEvent', () => {
  const payload = JSON.stringify({
    id: 'evt_1',
    type: 'customer.subscription.updated',
    created: 1,
    livemode: false,
    data: { object: { id: 'sub_1' } },
  });
  const now = new Date('2026-12-02T10:00:00Z');

  it('accepts a correctly signed, fresh event and returns it', () => {
    const event = verifyStripeEvent(Buffer.from(payload), signStripePayload(payload, SECRET, now), SECRET, { now });
    expect(event).toMatchObject({ id: 'evt_1', type: 'customer.subscription.updated' });
  });

  it('accepts any of several v1 signatures (secret rotation)', () => {
    const good = signStripePayload(payload, SECRET, now);
    const header = `${good.split(',')[0]},v1=${'0'.repeat(64)},${good.split(',')[1]}`;
    expect(() => verifyStripeEvent(payload, header, SECRET, { now })).not.toThrow();
  });

  it.each([
    ['a missing header', undefined],
    ['a wrong secret', signStripePayload(payload, 'whsec_other', now)],
    ['no timestamp', 'v1=' + 'a'.repeat(64)],
    ['a malformed signature', 't=1,v1=not-hex'],
  ])('refuses %s', (_name, header) => {
    expect(() => verifyStripeEvent(payload, header, SECRET, { now })).toThrow(StripeSignatureError);
  });

  it('refuses a body that was re-serialised or changed after signing', () => {
    const header = signStripePayload(payload, SECRET, now);
    const reserialised = JSON.stringify(JSON.parse(payload), null, 2);
    expect(() => verifyStripeEvent(reserialised, header, SECRET, { now })).toThrow(StripeSignatureError);
    expect(() => verifyStripeEvent(payload.replace('sub_1', 'sub_2'), header, SECRET, { now })).toThrow();
  });

  it('refuses stale or future timestamps outside the tolerance (replay window)', () => {
    const old = signStripePayload(payload, SECRET, new Date(now.getTime() - 301_000));
    expect(() => verifyStripeEvent(payload, old, SECRET, { now })).toThrow(StripeSignatureError);
    const future = signStripePayload(payload, SECRET, new Date(now.getTime() + 301_000));
    expect(() => verifyStripeEvent(payload, future, SECRET, { now })).toThrow(StripeSignatureError);
  });
});

describe('mapping', () => {
  it('maps prices to plans and never grants more than the default for an unknown price', () => {
    expect(planForPrice(PRICES, 'price_team_y')).toBe('team');
    expect(planForPrice(PRICES, 'price_biz_m')).toBe('business');
    expect(planForPrice(PRICES, 'price_someone_elses')).toBe('free');
    expect(priceFor(PRICES, 'business', 'annual')).toBeNull();
    expect(priceFor(PRICES, 'team', 'annual')).toBe('price_team_y');
  });

  it('maps Stripe statuses, keeping state for incomplete and failing safe for unknown ones', () => {
    expect(mapStripeStatus('active')).toBe('ACTIVE');
    expect(mapStripeStatus('trialing')).toBe('TRIALING');
    expect(mapStripeStatus('past_due')).toBe('PAST_DUE');
    expect(mapStripeStatus('unpaid')).toBe('PAST_DUE');
    expect(mapStripeStatus('incomplete')).toBeNull();
    expect(mapStripeStatus('incomplete_expired')).toBe('CANCELED');
    expect(mapStripeStatus('canceled')).toBe('CANCELED');
    expect(mapStripeStatus('some_future_status')).toBe('CANCELED');
  });
});

describe('StripeClient (against the fake Stripe server)', () => {
  const stripe = new FakeStripe();
  let client: StripeClient;

  beforeAll(async () => {
    await stripe.start();
    client = new StripeClient({ secretKey: stripe.secretKey, apiBaseUrl: stripe.url(), timeoutMs: 5_000 });
  });
  afterAll(async () => stripe.stop());

  it('creates a customer and a trial checkout session with the pinned version and idempotency key', async () => {
    const customer = await client.createCustomer({ name: 'Acme', organizationId: 'org-1', idempotencyKey: 'k-1' });
    const session = await client.createCheckoutSession({
      customerId: customer.id,
      priceId: 'price_team_m',
      organizationId: 'org-1',
      successUrl: 'https://app.example.com/o/org-1/plan?checkout=success',
      cancelUrl: 'https://app.example.com/o/org-1/plan?checkout=canceled',
      trialDays: 14,
      idempotencyKey: 'k-2',
    });
    expect(session.url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const request = stripe.requests.find((r) => r.path === '/v1/checkout/sessions');
    expect(request?.headers).toEqual({ 'idempotency-key': 'k-2', 'stripe-version': STRIPE_API_VERSION });
    expect(request?.form).toMatchObject({
      mode: 'subscription',
      customer: customer.id,
      client_reference_id: 'org-1',
      line_items: { '0': { price: 'price_team_m', quantity: '1' } },
      payment_method_collection: 'if_required',
      subscription_data: {
        metadata: { organization_id: 'org-1' },
        trial_period_days: '14',
        trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
      },
    });
  });

  it('collects a payment method as usual without a trial', async () => {
    await client.createCheckoutSession({
      customerId: 'cus_1',
      priceId: 'price_biz_m',
      organizationId: 'org-2',
      successUrl: 'https://app.example.com/s',
      cancelUrl: 'https://app.example.com/c',
    });
    const form = stripe.requests.filter((r) => r.path === '/v1/checkout/sessions').at(-1)?.form;
    expect(form).not.toHaveProperty('payment_method_collection');
    expect(form?.['subscription_data']).toEqual({ metadata: { organization_id: 'org-2' } });
  });

  it('retrieves a subscription with periods on its items', async () => {
    stripe.putSubscription({
      id: 'sub_123',
      customer: 'cus_9',
      status: 'trialing',
      priceId: 'price_team_m',
      periodStart: new Date('2026-12-01T00:00:00Z'),
      periodEnd: new Date('2026-12-15T00:00:00Z'),
      organizationId: 'org-9',
    });
    const state = subscriptionState(PRICES, await client.retrieveSubscription('sub_123'));
    expect(state).toEqual({
      plan: 'team',
      status: 'TRIALING',
      period: { start: new Date('2026-12-01T00:00:00Z'), end: new Date('2026-12-15T00:00:00Z') },
      priceId: 'price_team_m',
      cancelAtPeriodEnd: false,
      organizationId: 'org-9',
    });
  });

  it('classifies failures without exposing the key', async () => {
    const wrongKey = new StripeClient({ secretKey: 'sk_test_wrong', apiBaseUrl: stripe.url() });
    const unauthorized = (await wrongKey
      .createCustomer({ name: 'x', organizationId: 'o' })
      .catch((e) => e)) as StripeApiError;
    expect(unauthorized).toMatchObject({ status: 401, retryable: false });
    expect(unauthorized.message).not.toContain('sk_test_wrong');

    stripe.failNext(500);
    expect(await client.retrieveSubscription('sub_123').catch((e) => e)).toMatchObject({
      status: 500,
      retryable: true,
    });
    stripe.failNext(429);
    expect(await client.retrieveSubscription('sub_123').catch((e) => e)).toMatchObject({ retryable: true });
    expect(await client.retrieveSubscription('sub_missing').catch((e) => e)).toMatchObject({
      status: 404,
      retryable: false,
    });
    await expect(client.retrieveSubscription('../v1/customers')).rejects.toThrow('Invalid subscription id');

    const down = new StripeClient({ secretKey: 'sk_test_x', apiBaseUrl: 'http://127.0.0.1:1', timeoutMs: 2_000 });
    expect(await down.retrieveSubscription('sub_1').catch((e) => e)).toMatchObject({ status: null, retryable: true });
  });
});
