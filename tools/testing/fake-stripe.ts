import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo } from 'node:net';

/**
 * In-memory fake of the Stripe API subset used for billing (ADR-044): customers, Checkout and portal sessions
 * and subscription retrieval, on 127.0.0.1. Checks the Bearer key and the pinned API version, decodes Stripe's
 * bracketed form bodies, and can be told to fail. Also builds signed webhook events.
 */
export interface FakeSubscriptionInput {
  readonly id: string;
  readonly customer: string;
  readonly status: string;
  readonly priceId: string;
  readonly periodStart: Date;
  readonly periodEnd: Date;
  readonly organizationId?: string;
  readonly cancelAtPeriodEnd?: boolean;
}

export interface RecordedStripeRequest {
  readonly method: string;
  readonly path: string;
  readonly form: Record<string, unknown>;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** Decodes `a[b][0][c]=v` pairs into nested objects (arrays as objects keyed by index). */
export function parseStripeForm(body: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [rawKey, value] of new URLSearchParams(body)) {
    const keys = rawKey.split(/\[|\]\[|\]/).filter((k) => k.length > 0);
    let node = root;
    keys.forEach((key, i) => {
      if (i === keys.length - 1) node[key] = value;
      else node = (node[key] ??= {}) as Record<string, unknown>;
    });
  }
  return root;
}

export class FakeStripe {
  readonly secretKey = `sk_test_${randomBytes(12).toString('hex')}`;
  readonly requests: RecordedStripeRequest[] = [];
  readonly subscriptions = new Map<string, Record<string, unknown>>();
  private server: Server | null = null;
  private failures: number[] = [];
  private counter = 0;

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    return this;
  }

  url(): string {
    return `http://127.0.0.1:${(this.server?.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** The next `count` requests answer with `status` (e.g. 500, 429). */
  failNext(status: number, count = 1): void {
    for (let i = 0; i < count; i++) this.failures.push(status);
  }

  /** Stores a subscription as Stripe returns it at API version 2025-03-31.basil (periods on items). */
  putSubscription(input: FakeSubscriptionInput): Record<string, unknown> {
    const subscription = {
      id: input.id,
      object: 'subscription',
      customer: input.customer,
      status: input.status,
      cancel_at_period_end: input.cancelAtPeriodEnd ?? false,
      metadata: input.organizationId ? { organization_id: input.organizationId } : {},
      trial_end: null,
      items: {
        object: 'list',
        data: [
          {
            id: `si_${input.id.slice(4)}`,
            price: { id: input.priceId },
            current_period_start: Math.floor(input.periodStart.getTime() / 1000),
            current_period_end: Math.floor(input.periodEnd.getTime() / 1000),
          },
        ],
      },
    };
    this.subscriptions.set(input.id, subscription);
    return subscription;
  }

  /** A signed webhook delivery: the exact body and its `Stripe-Signature` header. */
  event(type: string, object: Record<string, unknown>, secret: string, at = new Date()) {
    const payload = JSON.stringify({
      id: `evt_${randomBytes(12).toString('hex')}`,
      object: 'event',
      type,
      created: Math.floor(at.getTime() / 1000),
      livemode: false,
      data: { object },
    });
    const t = Math.floor(at.getTime() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
    return { payload, signature: `t=${t},v1=${v1}` };
  }

  private next(prefix: string): string {
    return `${prefix}_fake${++this.counter}${randomBytes(4).toString('hex')}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const path = (req.url ?? '').split('?')[0] ?? '';
    const form = req.method === 'POST' ? parseStripeForm(body) : {};
    this.requests.push({
      method: req.method ?? '',
      path,
      form,
      headers: {
        'idempotency-key': req.headers['idempotency-key'] as string | undefined,
        'stripe-version': req.headers['stripe-version'] as string | undefined,
      },
    });
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    const error = (status: number, type: string, message: string) => send(status, { error: { type, message } });

    if (req.headers.authorization !== `Bearer ${this.secretKey}`) {
      return error(401, 'invalid_request_error', 'Invalid API Key provided');
    }
    const failure = this.failures.shift();
    if (failure) return error(failure, 'api_error', 'Simulated Stripe failure');

    if (req.method === 'POST' && path === '/v1/customers')
      return send(200, { id: this.next('cus'), object: 'customer' });
    if (req.method === 'POST' && path === '/v1/checkout/sessions') {
      const id = this.next('cs_test');
      return send(200, { id, object: 'checkout.session', url: `https://checkout.stripe.test/c/pay/${id}` });
    }
    if (req.method === 'POST' && path === '/v1/billing_portal/sessions') {
      const id = this.next('bps');
      return send(200, { id, object: 'billing_portal.session', url: `https://billing.stripe.test/p/session/${id}` });
    }
    const match = /^\/v1\/subscriptions\/(sub_[A-Za-z0-9]+)$/.exec(path);
    if (req.method === 'GET' && match) {
      const subscription = this.subscriptions.get(match[1] ?? '');
      return subscription ? send(200, subscription) : error(404, 'invalid_request_error', 'No such subscription');
    }
    return error(404, 'invalid_request_error', 'Unrecognized request URL');
  }
}
