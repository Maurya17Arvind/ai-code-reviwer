// Browser-safe: `zod/mini` keeps dashboard bundles small.
import * as z from 'zod/mini';
import { TimestampSchema } from './common';

/** One plan limit and how much of it is used (ADR-043). `limit` and `fraction` are null when unlimited. */
export const PlanLimitSchema = z.object({
  name: z.enum(['repositories', 'members', 'reviews', 'aiSpend']),
  /** For `aiSpend`: micro-dollars. */
  used: z.number(),
  limit: z.nullable(z.number()),
  fraction: z.nullable(z.number()),
  /** `warning` from 80 % of the limit, `reached` at or over it. */
  state: z.enum(['ok', 'warning', 'reached']),
});
export type PlanLimit = z.infer<typeof PlanLimitSchema>;

/** An organization's plan, its period and usage against every limit (`GET /v1/organizations/:id/plan`). */
export const PlanResponseSchema = z.object({
  /** `unlimited` when this installation does not enforce plans. */
  planId: z.enum(['free', 'team', 'business', 'unlimited']),
  planName: z.string(),
  enforced: z.boolean(),
  status: z.nullable(z.enum(['ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELED'])),
  /** Who set the plan: an operator, or billing (Phase 11). Null without a subscription. */
  source: z.nullable(z.enum(['operator', 'billing'])),
  period: z.object({ start: TimestampSchema, end: TimestampSchema }),
  fixProposals: z.boolean(),
  limits: z.array(PlanLimitSchema),
});
export type PlanResponse = z.infer<typeof PlanResponseSchema>;
