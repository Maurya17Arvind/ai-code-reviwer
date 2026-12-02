/**
 * Plan catalogue (ADR-043). Plans live in code so a change to a limit is a reviewed change with tests.
 * Limits are numbers; `Infinity` means unlimited. Money is in micro-dollars, like `model_executions.cost_micros`.
 */
export const PLAN_IDS = ['free', 'team', 'business'] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export interface Entitlements {
  /** Active repositories. */
  readonly maxRepositories: number;
  /** Members plus pending invitations. */
  readonly maxMembers: number;
  /** Reviews that ran (not skipped) per period. */
  readonly reviewsPerPeriod: number;
  /** Estimated AI spend per period, in micro-dollars. */
  readonly aiSpendMicrosPerPeriod: number;
  /** Whether fix proposals may be generated (combined with the organization policy; the stricter wins). */
  readonly fixProposals: boolean;
}

export interface Plan {
  readonly id: PlanId;
  readonly name: string;
  readonly entitlements: Entitlements;
}

const usd = (dollars: number) => dollars * 1_000_000;

export const PLANS: Readonly<Record<PlanId, Plan>> = {
  free: {
    id: 'free',
    name: 'Free',
    entitlements: {
      maxRepositories: 2,
      maxMembers: 3,
      reviewsPerPeriod: 50,
      aiSpendMicrosPerPeriod: usd(5),
      fixProposals: false,
    },
  },
  team: {
    id: 'team',
    name: 'Team',
    entitlements: {
      maxRepositories: 20,
      maxMembers: 25,
      reviewsPerPeriod: 1_000,
      aiSpendMicrosPerPeriod: usd(200),
      fixProposals: true,
    },
  },
  business: {
    id: 'business',
    name: 'Business',
    entitlements: {
      maxRepositories: 200,
      maxMembers: 250,
      reviewsPerPeriod: 10_000,
      aiSpendMicrosPerPeriod: usd(2_000),
      fixProposals: true,
    },
  },
};

/** What every organization gets when the installation does not enforce plans (self-hosted). */
export const UNLIMITED: Entitlements = {
  maxRepositories: Infinity,
  maxMembers: Infinity,
  reviewsPerPeriod: Infinity,
  aiSpendMicrosPerPeriod: Infinity,
  fixProposals: true,
};

/** Plan of an organization without a subscription row, when plans are enforced. */
export const DEFAULT_PLAN: PlanId = 'free';

export function isPlanId(value: string): value is PlanId {
  return (PLAN_IDS as readonly string[]).includes(value);
}

/** Subscription status as stored (ADR-043). */
export type SubscriptionStatus = 'ACTIVE' | 'TRIALING' | 'PAST_DUE' | 'CANCELED';

/**
 * Effective entitlements. With enforcement off everything is unlimited; with it on, the subscription's plan
 * decides. A missing or unknown plan, or a canceled subscription, falls back to the default plan (never to
 * unlimited). A past-due subscription keeps its plan until its grace period ends (`graceEndsAt`, set by billing;
 * ADR-044), then the default plan applies. Past due without a grace end (operator-assigned) keeps the plan.
 */
export function resolveEntitlements(input: {
  enforced: boolean;
  planId: string | null | undefined;
  status?: SubscriptionStatus | null;
  graceEndsAt?: Date | null;
  now?: Date;
}): {
  readonly planId: PlanId | 'unlimited';
  readonly entitlements: Entitlements;
} {
  if (!input.enforced) return { planId: 'unlimited', entitlements: UNLIMITED };
  const usable = input.status !== 'CANCELED' && !graceExpired(input) && input.planId && isPlanId(input.planId);
  const planId = usable ? (input.planId as PlanId) : DEFAULT_PLAN;
  return { planId, entitlements: PLANS[planId].entitlements };
}

/** Whether a past-due subscription's grace period is over at `now` (the end itself is no longer covered). */
export function graceExpired(input: {
  status?: SubscriptionStatus | null;
  graceEndsAt?: Date | null;
  now?: Date;
}): boolean {
  if (input.status !== 'PAST_DUE' || !input.graceEndsAt) return false;
  return (input.now ?? new Date()).getTime() >= input.graceEndsAt.getTime();
}
