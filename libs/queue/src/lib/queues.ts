import * as z from 'zod';

/**
 * Queue registry. Every queue and job name lives here so producers (api) and
 * consumers (worker) cannot drift apart. Review, publishing and fix queues are
 * added in the phases that introduce them.
 */
export const QueueName = {
  /** Infrastructure jobs: heartbeats, maintenance. */
  System: 'system',
  /** AI reviews of merge/pull requests (Phase 4+). */
  Reviews: 'reviews',
  /** Execution of human-approved Git operations (Phase 6). */
  Approvals: 'approvals',
  /** Transactional e-mail (Phase 9, ADR-040). */
  Mail: 'mail',
} as const;
export type QueueName = (typeof QueueName)[keyof typeof QueueName];

export const ReviewJobName = {
  MergeRequest: 'review-merge-request',
} as const;

/**
 * Payload of reviews:review-merge-request. Contains identifiers only — never code, tokens or
 * provider payloads; the worker re-fetches everything from the provider at `headSha`.
 */
export const ReviewMergeRequestJobSchema = z.object({
  organizationId: z.uuid(),
  repositoryId: z.uuid(),
  provider: z.enum(['gitlab', 'github']),
  requestId: z.int().positive(),
  headSha: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
  deliveryId: z.string().min(1).max(200),
  trigger: z.enum(['webhook', 'manual']),
});
export type ReviewMergeRequestJob = z.infer<typeof ReviewMergeRequestJobSchema>;

/** One job per (repository, MR, head commit). BullMQ job ids may not contain ':'. */
export function reviewJobId(
  job: Pick<ReviewMergeRequestJob, 'provider' | 'repositoryId' | 'requestId' | 'headSha'>,
): string {
  return `${job.provider}_${job.repositoryId}_${job.requestId}_${job.headSha}`;
}

export const ApprovalJobName = {
  Execute: 'execute-approval',
} as const;

/**
 * Payload of approvals:execute-approval. Only ids: the worker re-loads the approval, re-verifies its
 * binding, expiry, the provider's current head commit and the patch hash before writing anything.
 */
export const ExecuteApprovalJobSchema = z.object({
  organizationId: z.uuid(),
  approvalId: z.uuid(),
});
export type ExecuteApprovalJob = z.infer<typeof ExecuteApprovalJobSchema>;

/** One job per approval (an approval is single use). */
export function approvalJobId(approvalId: string): string {
  return `approval_${approvalId}`;
}

export const MailJobName = {
  Send: 'send-mail',
} as const;

/**
 * Why a message is sent. Each purpose has one template; token-bearing purposes make the worker mint
 * a single-use link. More purposes are added by the Phase 9 steps that need them.
 */
/** Mail about an account: the worker loads the user by id. */
export const UserMailPurposeSchema = z.enum([
  /** Self-service password reset: a single-use link to choose a new password. */
  'password_reset',
  /** Sign-up with an address that already has an account: no link, just a notice (no enumeration). */
  'account_exists',
  /** Self-service sign-up (ADR-041): a single-use link to verify the address and choose a password. */
  'signup_verification',
]);
export type UserMailPurpose = z.infer<typeof UserMailPurposeSchema>;

/** Why a message is sent. Each purpose has one template; token-bearing purposes make the worker mint a link. */
export const MailPurposeSchema = z.enum([
  ...UserMailPurposeSchema.options,
  /** Organization invitation (ADR-042): the worker loads the invitation by id and mints its link. */
  'invitation',
]);
export type MailPurpose = z.infer<typeof MailPurposeSchema>;

const MailJobContext = {
  /** Correlates the request that caused the mail with its delivery in the audit log. */
  correlationId: z.uuid(),
  requestId: z.string().min(1).max(200).nullable(),
};

/**
 * Payload of mail:send-mail (ADR-040). Ids and a purpose only: never an address, a link or a token.
 * Strict, so nothing else can be smuggled into Redis. The worker re-loads the records and mints any
 * token itself.
 */
export const SendMailJobSchema = z.discriminatedUnion('purpose', [
  z.strictObject({ purpose: UserMailPurposeSchema, userId: z.uuid(), ...MailJobContext }),
  z.strictObject({ purpose: z.literal('invitation'), invitationId: z.uuid(), ...MailJobContext }),
]);
export type SendMailJob = z.infer<typeof SendMailJobSchema>;

export const SystemJobName = {
  Heartbeat: 'heartbeat',
  /** Periodic recovery and housekeeping (Phase 8), scheduled by the worker. */
  Maintenance: 'maintenance',
} as const;
export type SystemJobName = (typeof SystemJobName)[keyof typeof SystemJobName];

/** Payload of system:heartbeat — proves end-to-end api → Redis → worker wiring. */
export const HeartbeatJobSchema = z.object({
  correlationId: z.uuid(),
  requestedAt: z.iso.datetime(),
  source: z.enum(['api', 'worker', 'test']),
});
export type HeartbeatJob = z.infer<typeof HeartbeatJobSchema>;

export const HeartbeatResultSchema = z.object({
  correlationId: z.uuid(),
  processedAt: z.iso.datetime(),
});
export type HeartbeatResult = z.infer<typeof HeartbeatResultSchema>;
