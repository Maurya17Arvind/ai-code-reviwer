import { type Entitlements } from './plans';

/** A usage period: start inclusive, end exclusive. */
export interface Period {
  readonly start: Date;
  readonly end: Date;
}

/** The calendar month (UTC) containing `at`. Used until billing provides its own periods (ADR-043). */
export function calendarMonth(at: Date): Period {
  const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
  const end = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
  return { start, end };
}

/**
 * The period usage is measured in: the subscription's billing period while it covers `at`, otherwise the
 * calendar month. A lapsed billing period (not renewed) therefore never freezes or resets usage oddly.
 */
export function effectivePeriod(
  billing: { start: Date | null; end: Date | null } | null | undefined,
  at: Date,
): Period {
  if (billing?.start && billing.end && billing.start <= at && at < billing.end) {
    return { start: billing.start, end: billing.end };
  }
  return calendarMonth(at);
}

/** Usage of one organization, as measured from recorded data. */
export interface Usage {
  readonly repositories: number;
  readonly members: number;
  readonly reviews: number;
  readonly aiSpendMicros: number;
}

export type LimitName = 'repositories' | 'members' | 'reviews' | 'aiSpend';

const LIMIT_OF: Readonly<Record<LimitName, (e: Entitlements) => number>> = {
  repositories: (e) => e.maxRepositories,
  members: (e) => e.maxMembers,
  reviews: (e) => e.reviewsPerPeriod,
  aiSpend: (e) => e.aiSpendMicrosPerPeriod,
};

const USED_OF: Readonly<Record<LimitName, (u: Usage) => number>> = {
  repositories: (u) => u.repositories,
  members: (u) => u.members,
  reviews: (u) => u.reviews,
  aiSpend: (u) => u.aiSpendMicros,
};

/** Whether adding `adding` more of something stays within the limit. */
export function allows(limit: number, used: number, adding = 1): boolean {
  return used + adding <= limit;
}

/** Whether the limit is already used up (nothing more may start). */
export function exhausted(limit: number, used: number): boolean {
  return used >= limit;
}

export interface LimitStatus {
  readonly name: LimitName;
  readonly used: number;
  /** `null` when unlimited. */
  readonly limit: number | null;
  /** 0–1 of the limit used (capped at 1); `null` when unlimited. */
  readonly fraction: number | null;
  /** `ok` below 80 %, `warning` from 80 %, `reached` at or over the limit. */
  readonly state: 'ok' | 'warning' | 'reached';
}

export const WARNING_FRACTION = 0.8;

/** Status of every limit, for the dashboard and for clear refusal messages. */
export function limitStatuses(entitlements: Entitlements, usage: Usage): LimitStatus[] {
  return (Object.keys(LIMIT_OF) as LimitName[]).map((name) => {
    const limit = LIMIT_OF[name](entitlements);
    const used = USED_OF[name](usage);
    if (!Number.isFinite(limit)) return { name, used, limit: null, fraction: null, state: 'ok' };
    const fraction = limit === 0 ? 1 : Math.min(1, used / limit);
    const state = used >= limit ? 'reached' : fraction >= WARNING_FRACTION ? 'warning' : 'ok';
    return { name, used, limit, fraction, state };
  });
}

/** Human-readable refusal for a limit, without any other organization's data. */
export function limitMessage(name: LimitName, limit: number): string {
  switch (name) {
    case 'repositories':
      return `Your plan allows ${limit} active repositories. Deactivate one or upgrade the plan.`;
    case 'members':
      return `Your plan allows ${limit} members, including pending invitations. Remove someone or upgrade the plan.`;
    case 'reviews':
      return `Your plan's ${limit} reviews for this period are used up. Reviews resume next period or after an upgrade.`;
    case 'aiSpend':
      return `Your plan's AI budget of US$ ${(limit / 1_000_000).toFixed(2)} for this period is used up.`;
  }
}
