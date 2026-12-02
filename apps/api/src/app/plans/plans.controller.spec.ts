import { type PlanSnapshot } from '@acra/database';
import { limitStatuses, PLANS, UNLIMITED } from '@acra/entitlements';
import { PlanResponseSchema } from '@acra/shared-contracts';
import { toPlanResponse } from './plans.controller';

const period = { start: new Date('2026-12-01T00:00:00Z'), end: new Date('2027-01-01T00:00:00Z') };
const usage = { repositories: 2, members: 1, reviews: 45, aiSpendMicros: 1_500_000 };

describe('toPlanResponse', () => {
  it('describes an enforced plan with its subscription and limit states', () => {
    const snapshot: PlanSnapshot = {
      planId: 'free',
      enforced: true,
      subscription: {
        plan: 'free',
        status: 'ACTIVE',
        currentPeriodStart: null,
        currentPeriodEnd: null,
        source: 'operator',
        cancelAtPeriodEnd: false,
        pastDueSince: null,
        graceEndsAt: null,
        updatedAt: new Date(),
      },
      entitlements: PLANS.free.entitlements,
      period,
      usage,
      limits: limitStatuses(PLANS.free.entitlements, usage),
    };
    const response = PlanResponseSchema.parse(toPlanResponse(snapshot));
    expect(response).toMatchObject({
      planId: 'free',
      planName: 'Free',
      status: 'ACTIVE',
      source: 'operator',
      fixProposals: false,
      period: { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' },
    });
    expect(response.limits.map((l) => [l.name, l.state])).toEqual([
      ['repositories', 'reached'],
      ['members', 'ok'],
      ['reviews', 'warning'],
      ['aiSpend', 'ok'],
    ]);
  });

  it('sends null instead of Infinity when plans are not enforced', () => {
    const snapshot: PlanSnapshot = {
      planId: 'unlimited',
      enforced: false,
      subscription: null,
      entitlements: UNLIMITED,
      period,
      usage,
      limits: limitStatuses(UNLIMITED, usage),
    };
    const response = toPlanResponse(snapshot);
    expect(JSON.parse(JSON.stringify(response))).toEqual(response); // survives JSON unchanged
    expect(response).toMatchObject({ planId: 'unlimited', planName: 'Unlimited', status: null, source: null });
    expect(response.limits.every((l) => l.limit === null && l.fraction === null && l.state === 'ok')).toBe(true);
  });
});
