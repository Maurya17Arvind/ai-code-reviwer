import { createHmac, timingSafeEqual } from 'node:crypto';
import * as z from 'zod';

/** Default tolerance for the signed timestamp, as Stripe's libraries use (5 minutes). */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

export class StripeSignatureError extends Error {
  override readonly name = 'StripeSignatureError';
}

/** A verified event. Only the fields the platform reads; the object stays untrusted data. */
export const StripeEventSchema = z.object({
  id: z.string().startsWith('evt_'),
  type: z.string().min(1).max(100),
  created: z.int(),
  livemode: z.boolean(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});
export type StripeEvent = z.infer<typeof StripeEventSchema>;

/**
 * Verifies `Stripe-Signature` over the exact raw body (ADR-044): HMAC-SHA256 of `${t}.${body}` with the endpoint
 * secret, any of the `v1` signatures (secret rotation), constant-time comparison, and a timestamp within the
 * tolerance (replay window). Throws on any failure without saying which part failed.
 */
export function verifyStripeEvent(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  secret: string,
  options: { toleranceSeconds?: number; now?: Date } = {},
): StripeEvent {
  const fail = () => new StripeSignatureError('Invalid Stripe signature');
  if (!signatureHeader || signatureHeader.length > 2_000) throw fail();
  const parts = signatureHeader.split(',').map((p) => p.trim().split('='));
  const timestamp = parts.find(([k]) => k === 't')?.[1];
  const signatures = parts.filter(([k, v]) => k === 'v1' && v && /^[0-9a-f]{64}$/.test(v)).map(([, v]) => v ?? '');
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || signatures.length === 0) throw fail();

  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
  const matches = signatures.some((s) => timingSafeEqual(Buffer.from(s, 'hex'), expected));
  if (!matches) throw fail();

  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > (options.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS)) throw fail();

  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    throw fail();
  }
  const parsed = StripeEventSchema.safeParse(json);
  if (!parsed.success) throw fail();
  return parsed.data;
}

/** Builds a valid `Stripe-Signature` header (tests and the fake server only). */
export function signStripePayload(payload: string, secret: string, at = new Date()): string {
  const t = Math.floor(at.getTime() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
  return `t=${t},v1=${v1}`;
}
