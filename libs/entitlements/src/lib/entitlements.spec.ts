import {
  allows,
  calendarMonth,
  DEFAULT_PLAN,
  effectivePeriod,
  exhausted,
  graceExpired,
  isPlanId,
  limitMessage,
  limitStatuses,
  PLAN_IDS,
  PLANS,
  resolveEntitlements,
  UNLIMITED,
} from '../index';

describe('plan catalogue', () => {
  it('has strictly growing limits from free to business', () => {
    const [free, team, business] = PLAN_IDS.map((id) => PLANS[id].entitlements);
    for (const key of ['maxRepositories', 'maxMembers', 'reviewsPerPeriod', 'aiSpendMicrosPerPeriod'] as const) {
      expect(free?.[key]).toBeLessThan(team?.[key] ?? 0);
      expect(team?.[key]).toBeLessThan(business?.[key] ?? 0);
    }
    expect(free?.fixProposals).toBe(false);
    expect(team?.fixProposals).toBe(true);
  });

  it('keeps plan ids stable (billing maps prices onto them)', () => {
    expect(PLAN_IDS).toEqual(['free', 'team', 'business']);
    expect(isPlanId('team')).toBe(true);
    expect(isPlanId('unlimited')).toBe(false);
    expect(isPlanId('TEAM')).toBe(false);
  });
});

describe('resolveEntitlements', () => {
  it('is unlimited when the installation does not enforce plans, whatever the subscription says', () => {
    expect(resolveEntitlements({ enforced: false, planId: 'free' })).toEqual({
      planId: 'unlimited',
      entitlements: UNLIMITED,
    });
  });

  it("uses the subscription's plan when enforced", () => {
    expect(resolveEntitlements({ enforced: true, planId: 'business' }).entitlements).toBe(PLANS.business.entitlements);
  });

  it('falls back to the default plan, never to unlimited, for a missing or unknown plan', () => {
    for (const planId of [null, undefined, '', 'unlimited', 'enterprise']) {
      expect(resolveEntitlements({ enforced: true, planId })).toEqual({
        planId: DEFAULT_PLAN,
        entitlements: PLANS[DEFAULT_PLAN].entitlements,
      });
    }
  });
});

describe('subscription status', () => {
  it('falls back to the default plan when canceled, and keeps the plan while past due', () => {
    expect(resolveEntitlements({ enforced: true, planId: 'team', status: 'CANCELED' }).planId).toBe(DEFAULT_PLAN);
    expect(resolveEntitlements({ enforced: true, planId: 'team', status: 'PAST_DUE' }).planId).toBe('team');
    expect(resolveEntitlements({ enforced: true, planId: 'team', status: 'TRIALING' }).planId).toBe('team');
  });

  it('keeps a past-due plan during the grace period and applies the default plan from its end', () => {
    const graceEndsAt = new Date('2026-12-09T10:00:00Z');
    const at = (iso: string) =>
      resolveEntitlements({ enforced: true, planId: 'team', status: 'PAST_DUE', graceEndsAt, now: new Date(iso) });
    expect(at('2026-12-09T09:59:59.999Z').planId).toBe('team');
    expect(at('2026-12-09T10:00:00Z').planId).toBe(DEFAULT_PLAN);
    expect(at('2026-12-09T10:00:00Z').entitlements).toBe(PLANS[DEFAULT_PLAN].entitlements);
    expect(graceExpired({ status: 'PAST_DUE', graceEndsAt, now: new Date('2026-12-10T00:00:00Z') })).toBe(true);
    // A grace end only matters while past due (e.g. the payment succeeded and the row is ACTIVE again).
    expect(graceExpired({ status: 'ACTIVE', graceEndsAt, now: new Date('2027-01-01T00:00:00Z') })).toBe(false);
    expect(graceExpired({ status: 'PAST_DUE', graceEndsAt: null })).toBe(false);
  });
});

describe('effectivePeriod', () => {
  const at = new Date('2026-12-10T10:00:00Z');
  it('uses a billing period that covers the moment', () => {
    const billing = { start: new Date('2026-11-25T00:00:00Z'), end: new Date('2026-12-25T00:00:00Z') };
    expect(effectivePeriod(billing, at)).toEqual(billing);
  });
  it('falls back to the calendar month without a billing period or after it lapsed', () => {
    const month = calendarMonth(at);
    expect(effectivePeriod(null, at)).toEqual(month);
    expect(effectivePeriod({ start: null, end: null }, at)).toEqual(month);
    const lapsed = { start: new Date('2026-10-25T00:00:00Z'), end: new Date('2026-11-25T00:00:00Z') };
    expect(effectivePeriod(lapsed, at)).toEqual(month);
  });
});

describe('calendarMonth', () => {
  it('spans the UTC month, end exclusive, across year ends and leap years', () => {
    expect(calendarMonth(new Date('2026-12-31T23:59:59.999Z'))).toEqual({
      start: new Date('2026-12-01T00:00:00.000Z'),
      end: new Date('2027-01-01T00:00:00.000Z'),
    });
    expect(calendarMonth(new Date('2028-02-15T12:00:00Z')).end).toEqual(new Date('2028-03-01T00:00:00Z'));
    // Midnight UTC belongs to the new month even where local time is still the previous day.
    expect(calendarMonth(new Date('2027-01-01T00:00:00Z')).start).toEqual(new Date('2027-01-01T00:00:00Z'));
  });
});

describe('limits', () => {
  it('allows up to and including the limit, and is exhausted at it', () => {
    expect(allows(2, 1)).toBe(true);
    expect(allows(2, 2)).toBe(false);
    expect(allows(5, 2, 3)).toBe(true);
    expect(allows(5, 2, 4)).toBe(false);
    expect(allows(Infinity, 1e12)).toBe(true);
    expect(exhausted(50, 49)).toBe(false);
    expect(exhausted(50, 50)).toBe(true);
    expect(exhausted(Infinity, 1e12)).toBe(false);
  });

  it('reports ok, warning from 80 % and reached, and null limits for unlimited', () => {
    const statuses = limitStatuses(PLANS.free.entitlements, {
      repositories: 1,
      members: 3,
      reviews: 40,
      aiSpendMicros: 7_000_000,
    });
    expect(statuses).toEqual([
      { name: 'repositories', used: 1, limit: 2, fraction: 0.5, state: 'ok' },
      { name: 'members', used: 3, limit: 3, fraction: 1, state: 'reached' },
      { name: 'reviews', used: 40, limit: 50, fraction: 0.8, state: 'warning' },
      { name: 'aiSpend', used: 7_000_000, limit: 5_000_000, fraction: 1, state: 'reached' },
    ]);
    expect(limitStatuses(UNLIMITED, { repositories: 99, members: 99, reviews: 99, aiSpendMicros: 99 })).toEqual(
      expect.arrayContaining([{ name: 'reviews', used: 99, limit: null, fraction: null, state: 'ok' }]),
    );
  });

  it('explains which limit was reached', () => {
    expect(limitMessage('repositories', 2)).toContain('2 active repositories');
    expect(limitMessage('aiSpend', 5_000_000)).toContain('US$ 5.00');
  });
});
