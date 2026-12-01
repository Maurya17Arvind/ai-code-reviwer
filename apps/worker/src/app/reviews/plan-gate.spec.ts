import { type PlanSnapshot } from '@acra/database';
import { limitStatuses, PLANS, UNLIMITED } from '@acra/entitlements';
import { WorkerMetrics } from '../ops/worker-metrics';
import { type WorkerConfig } from '../worker-config';
import { MergeRequestReviewService, planLimitReached } from './merge-request-review.service';

const ORG = '0193a0d2-6b1e-7c3a-9f00-0000000000a1';
const REPO = '0193a0d2-6b1e-7c3a-9f00-0000000000a2';

function snapshot(usage: Partial<PlanSnapshot['usage']>, plan: 'free' | 'unlimited' = 'free'): PlanSnapshot {
  const entitlements = plan === 'free' ? PLANS.free.entitlements : UNLIMITED;
  const full = { repositories: 1, members: 1, reviews: 0, aiSpendMicros: 0, ...usage };
  return {
    planId: plan,
    enforced: plan === 'free',
    subscription: null,
    entitlements,
    period: { start: new Date('2026-12-01T00:00:00Z'), end: new Date('2027-01-01T00:00:00Z') },
    usage: full,
    limits: limitStatuses(entitlements, full),
  };
}

describe('planLimitReached (ADR-043)', () => {
  it('stops at the review quota, counting a retried review only once', () => {
    expect(planLimitReached(snapshot({ reviews: 49 }), 'QUEUED')).toBeNull();
    expect(planLimitReached(snapshot({ reviews: 50 }), 'QUEUED')).toMatchObject({ limit: 'reviews' });
    // A retried job whose session already counts (RUNNING/FAILED) is not counted against itself.
    expect(planLimitReached(snapshot({ reviews: 50 }), 'FAILED')).toBeNull();
    expect(planLimitReached(snapshot({ reviews: 51 }), 'RUNNING')).toMatchObject({ limit: 'reviews' });
  });

  it('stops when the AI budget is used up', () => {
    expect(planLimitReached(snapshot({ aiSpendMicros: 4_999_999 }), 'QUEUED')).toBeNull();
    const reached = planLimitReached(snapshot({ aiSpendMicros: 5_000_000 }), 'QUEUED');
    expect(reached).toEqual({ limit: 'aiSpend', reason: expect.stringContaining('US$ 5.00') });
  });

  it('never stops anything when plans are not enforced', () => {
    expect(planLimitReached(snapshot({ reviews: 1e9, aiSpendMicros: 1e15 }, 'unlimited'), 'QUEUED')).toBeNull();
  });
});

describe('MergeRequestReviewService plan gate', () => {
  function service(plan: PlanSnapshot) {
    const calls: string[] = [];
    const store = {
      findRepositoryForReview: async () => ({
        id: REPO,
        organizationId: ORG,
        provider: 'GITLAB',
        isActive: true,
        connection: { id: 'c1', deletedAt: null },
      }),
      beginSession: async () => ({ id: 's1', created: true, status: 'QUEUED' }),
      updateSessionStatus: vi.fn(
        async (_t: unknown, _id: string, status: string, extra?: { errorMessage?: string }) => {
          calls.push(`${status}:${extra?.errorMessage ?? ''}`);
        },
      ),
    };
    const plans = {
      snapshot: vi.fn(async () => plan),
      auditLimitReached: vi.fn(async () => undefined),
    };
    const createReviewers = vi.fn();
    const providers = { forRepository: vi.fn() };
    const metrics = new WorkerMetrics();
    const instance = new MergeRequestReviewService(
      store as never,
      { PLANS_ENFORCED: true } as WorkerConfig,
      createReviewers as never,
      providers as never,
      {} as never,
      {} as never,
      metrics,
      plans as never,
    );
    return { instance, calls, plans, createReviewers, providers, metrics };
  }

  const job = {
    organizationId: ORG,
    repositoryId: REPO,
    provider: 'gitlab',
    requestId: 7,
    headSha: 'a'.repeat(40),
    deliveryId: 'd1',
    trigger: 'webhook',
  };

  it('skips an over-quota review before any model or Git provider is touched, and audits it', async () => {
    const { instance, calls, plans, createReviewers, providers, metrics } = service(snapshot({ reviews: 50 }));
    const outcome = await instance.run(job);
    expect(outcome).toMatchObject({ status: 'skipped', reason: expect.stringContaining('50 reviews') });
    expect(calls).toEqual([expect.stringMatching(/^SKIPPED:Your plan's 50 reviews/)]);
    expect(createReviewers).not.toHaveBeenCalled();
    expect(providers.forRepository).not.toHaveBeenCalled();
    expect(plans.auditLimitReached).toHaveBeenCalledWith({ organizationId: ORG }, 'reviews', {
      reviewSessionId: 's1',
      planId: 'free',
    });
    expect(metrics.planLimits.render()).toContain('acra_plan_limit_hits_total{limit="reviews"} 1');
  });

  it('lets a review within its plan proceed to RUNNING', async () => {
    const { instance, calls, providers } = service(snapshot({ reviews: 3 }));
    providers.forRepository.mockRejectedValue(new Error('stop here'));
    await expect(instance.run(job)).rejects.toThrow('stop here');
    expect(calls[0]).toBe('RUNNING:');
  });
});
