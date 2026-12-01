import * as z from 'zod';

const booleanFlag = z.enum(['true', 'false', '1', '0']).transform((value) => value === 'true' || value === '1');

/**
 * Plan enforcement (ADR-043). Off by default: self-hosted installations keep unlimited use. API and worker must
 * agree, so production compose sets it once for both.
 */
export const PlansEnvSchema = z.object({
  PLANS_ENFORCED: booleanFlag.default(false),
});
export type PlansEnv = z.infer<typeof PlansEnvSchema>;
