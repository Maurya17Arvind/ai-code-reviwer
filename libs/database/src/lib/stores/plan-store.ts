import {
  type Entitlements,
  effectivePeriod,
  type LimitStatus,
  limitStatuses,
  type Period,
  type PlanId,
  resolveEntitlements,
  type SubscriptionStatus,
  type Usage,
} from '@acra/entitlements';
import { Inject, Injectable } from '@nestjs/common';
import { type Prisma, type PrismaClient } from '../../generated/prisma/client';
import { PRISMA_CLIENT } from '../tokens';
import { type TenantContext } from './review-store';

/** Review statuses that count as a review that ran (skipped and superseded ones do not; ADR-043). */
export const COUNTED_REVIEW_STATUSES = ['RUNNING', 'COMPLETED', 'PARTIAL', 'FAILED'] as const;

export interface SubscriptionRecord {
  readonly plan: string;
  readonly status: SubscriptionStatus;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly source: 'operator' | 'billing';
  /** Billing (Phase 11): cancellation scheduled for the period end, and past-due grace. */
  readonly cancelAtPeriodEnd: boolean;
  readonly pastDueSince: Date | null;
  readonly graceEndsAt: Date | null;
  readonly updatedAt: Date;
}

export const SUBSCRIPTION_SELECT = {
  plan: true,
  status: true,
  currentPeriodStart: true,
  currentPeriodEnd: true,
  source: true,
  cancelAtPeriodEnd: true,
  pastDueSince: true,
  graceEndsAt: true,
  updatedAt: true,
} as const;

/** Maps a selected row; anything but "billing" is an operator row. */
export function toSubscriptionRecord(row: Omit<SubscriptionRecord, 'source'> & { source: string }): SubscriptionRecord {
  return { ...row, source: row.source === 'billing' ? 'billing' : 'operator' };
}

/** Everything about an organization's plan at one moment, from one set of queries. */
export interface PlanSnapshot {
  readonly planId: PlanId | 'unlimited';
  readonly enforced: boolean;
  readonly subscription: SubscriptionRecord | null;
  readonly entitlements: Entitlements;
  readonly period: Period;
  readonly usage: Usage;
  readonly limits: readonly LimitStatus[];
}

/**
 * Plans and usage (ADR-043). Usage is measured from recorded data (repositories, members, invitations, review
 * sessions, model executions) with the same queries for display and enforcement, so the two cannot disagree.
 */
@Injectable()
export class PlanStore {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: PrismaClient) {}

  async getSubscription(tenant: TenantContext): Promise<SubscriptionRecord | null> {
    const row = await this.prisma.organizationSubscription.findUnique({
      where: { organizationId: tenant.organizationId },
      select: SUBSCRIPTION_SELECT,
    });
    return row ? toSubscriptionRecord(row) : null;
  }

  /**
   * Assigns a plan as an operator and audits the change at organization level. Without a user (operator CLI)
   * the platform is the actor. The row stops following Stripe: billing fields are cleared, so a later
   * cancellation of the old Stripe subscription does not undo the assignment (ADR-044). Billing writes go
   * through BillingStore.
   */
  async assignPlan(
    tenant: TenantContext,
    input: {
      plan: PlanId;
      assignedById: string | null;
      status?: SubscriptionStatus;
      period?: { start: Date; end: Date } | null;
    },
    context: { requestId?: string | null } = {},
  ): Promise<SubscriptionRecord> {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.organizationSubscription.findUnique({
        where: { organizationId: tenant.organizationId },
        select: { plan: true, status: true, source: true },
      });
      const data = {
        plan: input.plan,
        status: input.status ?? 'ACTIVE',
        source: 'operator',
        assignedById: input.assignedById,
        currentPeriodStart: input.period?.start ?? null,
        currentPeriodEnd: input.period?.end ?? null,
        stripeSubscriptionId: null,
        stripePriceId: null,
        cancelAtPeriodEnd: false,
        pastDueSince: null,
        graceEndsAt: null,
      } as const;
      const row = await tx.organizationSubscription.upsert({
        where: { organizationId: tenant.organizationId },
        create: { organizationId: tenant.organizationId, ...data },
        update: data,
        select: SUBSCRIPTION_SELECT,
      });
      await tx.auditLog.create({
        data: {
          organizationId: tenant.organizationId,
          actorType: input.assignedById ? 'USER' : 'SYSTEM',
          actorUserId: input.assignedById,
          action: 'plan.assigned',
          targetType: 'organization',
          targetId: tenant.organizationId,
          metadata: {
            plan: input.plan,
            status: data.status,
            source: 'operator',
            previousPlan: before?.plan ?? null,
            previousStatus: before?.status ?? null,
            previousSource: before?.source ?? null,
          } as Prisma.InputJsonValue,
          requestId: context.requestId ?? null,
        },
      });
      return toSubscriptionRecord(row);
    });
  }

  /** Entitlements only (no usage queries), for checks inside other stores' transactions. */
  async entitlementsFor(tenant: TenantContext, enforced: boolean, now = new Date()): Promise<Entitlements> {
    if (!enforced) return resolveEntitlements({ enforced, planId: null }).entitlements;
    return resolveEntitlements(resolverInput(await this.getSubscription(tenant), enforced, now)).entitlements;
  }

  /** Records that a plan limit stopped work (organization audit log, the platform as actor). */
  async auditLimitReached(tenant: TenantContext, limit: string, metadata: Record<string, unknown>): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        organizationId: tenant.organizationId,
        actorType: 'SYSTEM',
        actorUserId: null,
        action: 'plan.limit_reached',
        targetType: 'organization',
        targetId: tenant.organizationId,
        metadata: { limit, ...metadata } as Prisma.InputJsonValue,
      },
    });
  }

  /** Usage in a period. Repositories and members are current counts; reviews and AI spend are per period. */
  async measureUsage(tenant: TenantContext, period: Period, now = new Date()): Promise<Usage> {
    const organizationId = tenant.organizationId;
    const inPeriod = { gte: period.start, lt: period.end };
    const [repositories, members, invitations, reviews, spend] = await Promise.all([
      this.prisma.repository.count({ where: { organizationId, isActive: true, deletedAt: null } }),
      this.prisma.organizationMember.count({ where: { organizationId } }),
      this.prisma.organizationInvitation.count({
        where: { organizationId, acceptedAt: null, declinedAt: null, revokedAt: null, expiresAt: { gt: now } },
      }),
      this.prisma.reviewSession.count({
        where: { organizationId, status: { in: [...COUNTED_REVIEW_STATUSES] }, createdAt: inPeriod },
      }),
      this.prisma.modelExecution.aggregate({
        where: { organizationId, createdAt: inPeriod },
        _sum: { costMicros: true },
      }),
    ]);
    return {
      repositories,
      members: members + invitations,
      reviews,
      aiSpendMicros: Number(spend._sum.costMicros ?? 0n),
    };
  }

  /** Plan, entitlements, period, usage and limit states of an organization at `now`. */
  async snapshot(tenant: TenantContext, options: { enforced: boolean; now?: Date }): Promise<PlanSnapshot> {
    const now = options.now ?? new Date();
    const subscription = await this.getSubscription(tenant);
    const { planId, entitlements } = resolveEntitlements(resolverInput(subscription, options.enforced, now));
    const period = effectivePeriod(
      subscription ? { start: subscription.currentPeriodStart, end: subscription.currentPeriodEnd } : null,
      now,
    );
    const usage = await this.measureUsage(tenant, period, now);
    return {
      planId,
      enforced: options.enforced,
      subscription,
      entitlements,
      period,
      usage,
      limits: limitStatuses(entitlements, usage),
    };
  }
}

function resolverInput(subscription: SubscriptionRecord | null, enforced: boolean, now: Date) {
  return {
    enforced,
    planId: subscription?.plan,
    status: subscription?.status ?? null,
    graceEndsAt: subscription?.graceEndsAt ?? null,
    now,
  };
}
