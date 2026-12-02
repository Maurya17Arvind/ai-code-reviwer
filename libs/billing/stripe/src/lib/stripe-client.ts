import * as z from 'zod';

/** API version this client is written against (ADR-044). Billing periods live on subscription items. */
export const STRIPE_API_VERSION = '2025-03-31.basil';
export const STRIPE_API_BASE_URL = 'https://api.stripe.com';

export interface StripeClientOptions {
  /** `sk_live_…`, `sk_test_…` or a restricted `rk_…` key. Never logged or included in errors. */
  readonly secretKey: string;
  /** Overridable only for the fake server in tests. */
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/** A failed Stripe call. `retryable` for network errors, 429 and 5xx. Messages are Stripe's, never the key. */
export class StripeApiError extends Error {
  override readonly name = 'StripeApiError';

  constructor(
    message: string,
    readonly status: number | null,
    readonly type: string | null,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/** Form value as Stripe expects it: nested objects and arrays become `a[b][0]=…`. */
type FormValue = string | number | boolean | null | undefined | FormValue[] | { [key: string]: FormValue };

/** Encodes parameters the way Stripe's API reads them (application/x-www-form-urlencoded with brackets). */
export function toStripeForm(params: Record<string, FormValue>): string {
  const pairs: string[] = [];
  const walk = (key: string, value: FormValue) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) value.forEach((item, i) => walk(`${key}[${i}]`, item));
    else if (typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(`${key}[${k}]`, v);
    else pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  };
  for (const [key, value] of Object.entries(params)) walk(key, value);
  return pairs.join('&');
}

const unixSeconds = z.int().nonnegative();

/** The parts of a Stripe Subscription the platform uses (API version above). */
export const StripeSubscriptionSchema = z.object({
  id: z.string().startsWith('sub_'),
  customer: z.union([z.string(), z.object({ id: z.string() }).transform((c) => c.id)]),
  status: z.string(),
  cancel_at_period_end: z.boolean().default(false),
  metadata: z.record(z.string(), z.string()).default({}),
  trial_end: unixSeconds.nullable().default(null),
  items: z.object({
    data: z
      .array(
        z.object({
          price: z.object({ id: z.string() }),
          current_period_start: unixSeconds,
          current_period_end: unixSeconds,
        }),
      )
      .min(1),
  }),
});
export type StripeSubscription = z.infer<typeof StripeSubscriptionSchema>;

const IdSchema = z.object({ id: z.string() });
const SessionSchema = z.object({ id: z.string(), url: z.url({ protocol: /^https?$/ }) });

export interface CheckoutSessionInput {
  readonly customerId: string;
  readonly priceId: string;
  readonly organizationId: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
  /** Days of a card-free trial; omitted or 0 for none. */
  readonly trialDays?: number;
  /** Stripe idempotency key, so a retried request never creates two sessions. */
  readonly idempotencyKey?: string;
}

/**
 * Minimal Stripe REST client for billing (ADR-044): customers, Checkout and portal sessions, subscription
 * retrieval. Fixed host and pinned API version; every response is validated.
 */
export class StripeClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: StripeClientOptions) {
    this.baseUrl = (options.apiBaseUrl ?? STRIPE_API_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  async createCustomer(input: {
    name: string;
    organizationId: string;
    idempotencyKey?: string;
  }): Promise<{ id: string }> {
    return this.request(
      'POST',
      '/v1/customers',
      IdSchema,
      { name: input.name.slice(0, 256), metadata: { organization_id: input.organizationId } },
      input.idempotencyKey,
    );
  }

  /** A subscription Checkout Session; the organization id travels in the subscription's metadata. */
  async createCheckoutSession(input: CheckoutSessionInput): Promise<{ id: string; url: string }> {
    const trial = input.trialDays && input.trialDays > 0;
    return this.request(
      'POST',
      '/v1/checkout/sessions',
      SessionSchema,
      {
        mode: 'subscription',
        customer: input.customerId,
        client_reference_id: input.organizationId,
        line_items: [{ price: input.priceId, quantity: 1 }],
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        subscription_data: {
          metadata: { organization_id: input.organizationId },
          ...(trial
            ? {
                trial_period_days: input.trialDays,
                trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
              }
            : {}),
        },
        // A trial can start without a card; paid plans collect one as usual.
        ...(trial ? { payment_method_collection: 'if_required' } : {}),
      },
      input.idempotencyKey,
    );
  }

  async createPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ id: string; url: string }> {
    return this.request('POST', '/v1/billing_portal/sessions', SessionSchema, {
      customer: input.customerId,
      return_url: input.returnUrl,
    });
  }

  async retrieveSubscription(subscriptionId: string): Promise<StripeSubscription> {
    if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId)) {
      throw new StripeApiError('Invalid subscription id', null, null, false);
    }
    return this.request('GET', `/v1/subscriptions/${subscriptionId}`, StripeSubscriptionSchema);
  }

  private async request<T extends z.ZodType>(
    method: 'GET' | 'POST',
    path: string,
    schema: T,
    params?: Record<string, FormValue>,
    idempotencyKey?: string,
  ): Promise<z.infer<T>> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.options.secretKey}`,
      'stripe-version': STRIPE_API_VERSION,
    };
    if (params) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(params ? { body: toStripeForm(params) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new StripeApiError('Stripe could not be reached', null, null, true);
    }
    const body = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
      const error = (body as { error?: { message?: unknown; type?: unknown } } | null)?.error;
      const message = typeof error?.message === 'string' ? error.message.slice(0, 300) : `HTTP ${response.status}`;
      throw new StripeApiError(
        `Stripe ${method} ${path.replace(/\/sub_[A-Za-z0-9]+$/, '/…')} failed: ${message}`,
        response.status,
        typeof error?.type === 'string' ? error.type : null,
        response.status === 429 || response.status >= 500,
      );
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new StripeApiError('Unexpected Stripe response', response.status, null, false);
    return parsed.data;
  }
}
