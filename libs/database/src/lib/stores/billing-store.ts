import { type PlanId, type SubscriptionStatus } from '@acra/entitlements';
import { Inject, Injectable } from '@nestjs/common';
import { type Prisma, type PrismaClient } from '../../generated/prisma/client';
import { PRISMA_CLIENT } from '../tokens';
import { type TenantContext } from './review-store';

const DAY_MS = 86_400_000;

export interface BillingAccountRecord {
  readonly stripeCustomerId: string;
  readonly livemode: boolean;
  readonly trialUsedAt: Date | null;
}

/** A Stripe subscription as retrieved from Stripe and mapped to platform terms (ADR-044). */
export interface StripeSubscriptionSync {
  readonly subscriptionId: string;
  readonly customerId: string;
  readonly plan: PlanId;
  /** Null for `incomplete` (first payment pending): the stored state is kept. */
  readonly status: SubscriptionStatus | null;
  readonly period: { readonly start: Date; readonly end: Date };
  readonly priceId: string;
  readonly cancelAtPeriodEnd: boolean;
}

/** applied: the row changed; unchanged: already in that state; ignored: not for this organization's row. */
export type SyncOutcome = 'applied' | 'unchanged' | 'ignored';

export interface StripeEventRef {
  readonly id: string;
  readonly type: string;
  readonly livemode: boolean;
}

export type ProcessEventResult =
  | { readonly duplicate: true }
  | { readonly duplicate: false; readonly organizationId: string | null; readonly outcome: SyncOutcome };

/**
 * Billing records (Phase 11, ADR-044): the organization's Stripe customer, the Stripe-driven subscription row
 * and processed webhook events. Stripe is the source of truth; these methods only store what was retrieved
 * from it, idempotently.
 */
@Injectable()
export class BillingStore {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: PrismaClient) {}

  async getAccount(tenant: TenantContext): Promise<BillingAccountRecord | null> {
    return this.prisma.billingAccount.findUnique({
      where: { organizationId: tenant.organizationId },
      select: { stripeCustomerId: true, livemode: true, trialUsedAt: true },
    });
  }

  /**
   * Records the organization's Stripe customer. An existing customer in the same mode wins (two owners racing
   * to check out keep one customer). A customer from the other mode (test keys replaced by live keys) is
   * replaced, and its trial use is forgotten: test-mode trials were never real.
   */
  async saveCustomer(
    tenant: TenantContext,
    input: { customerId: string; livemode: boolean },
  ): Promise<BillingAccountRecord> {
    const select = { stripeCustomerId: true, livemode: true, trialUsedAt: true } as const;
    return this.prisma.$transaction(async (tx) => {
      await lockOrganization(tx, tenant.organizationId);
      const existing = await tx.billingAccount.findUnique({ where: { organizationId: tenant.organizationId }, select });
      if (existing && existing.livemode === input.livemode) return existing;
      if (existing) {
        return tx.billingAccount.update({
          where: { organizationId: tenant.organizationId },
          data: { stripeCustomerId: input.customerId, livemode: input.livemode, trialUsedAt: null },
          select,
        });
      }
      return tx.billingAccount.create({
        data: { organizationId: tenant.organizationId, stripeCustomerId: input.customerId, livemode: input.livemode },
        select,
      });
    });
  }

  /** The Stripe subscription currently driving the organization's plan, if any. */
  async currentStripeSubscription(tenant: TenantContext): Promise<{ id: string; status: SubscriptionStatus } | null> {
    const row = await this.prisma.organizationSubscription.findUnique({
      where: { organizationId: tenant.organizationId },
      select: { stripeSubscriptionId: true, status: true },
    });
    return row?.stripeSubscriptionId ? { id: row.stripeSubscriptionId, status: row.status } : null;
  }

  /**
   * Processes a verified webhook event at most once. The event id is inserted first, inside the transaction:
   * a concurrent delivery of the same event waits on the unique key and then sees a duplicate; if `work`
   * fails, nothing is recorded and Stripe's retry processes it again. `work` may call Stripe (fetch-then-apply)
   * and should lock the organization before reading Stripe, so updates for one organization apply in order.
   */
  async processEvent(
    event: StripeEventRef,
    work: (tx: BillingEventTransaction) => Promise<{ organizationId: string | null; outcome: SyncOutcome }>,
    options: { timeoutMs?: number } = {},
  ): Promise<ProcessEventResult> {
    return this.prisma.$transaction(
      async (tx) => {
        const inserted = await tx.$executeRaw`
          INSERT INTO "stripe_events" ("id", "type", "livemode", "outcome")
          VALUES (${event.id}, ${event.type}, ${event.livemode}, 'ignored')
          ON CONFLICT ("id") DO NOTHING`;
        if (inserted === 0) return { duplicate: true } as const;
        const result = await work(new BillingEventTransaction(tx));
        await tx.stripeEvent.update({
          where: { id: event.id },
          data: { outcome: result.outcome, organizationId: result.organizationId },
        });
        return { duplicate: false, ...result } as const;
      },
      { maxWait: 10_000, timeout: options.timeoutMs ?? 30_000 },
    );
  }

  /** Applies a retrieved subscription outside a webhook (e.g. right after checkout); same rules. */
  async applySubscription(
    organizationId: string,
    sync: StripeSubscriptionSync,
    options: ApplyOptions,
  ): Promise<SyncOutcome> {
    return this.prisma.$transaction((tx) =>
      new BillingEventTransaction(tx).applySubscription(organizationId, sync, options),
    );
  }
}

export interface ApplyOptions {
  readonly graceDays: number;
  readonly now?: Date;
  /** Stripe event that caused the sync, for the audit entry. */
  readonly eventId?: string | null;
}

type Tx = Prisma.TransactionClient;

/** Serialises billing writes for one organization until the transaction ends (re-entrant). */
async function lockOrganization(tx: Tx, organizationId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`billing:${organizationId}`}, 0))) AS l`;
}

/** Operations available while processing one webhook event. */
export class BillingEventTransaction {
  constructor(private readonly tx: Tx) {}

  lockOrganization(organizationId: string): Promise<void> {
    return lockOrganization(this.tx, organizationId);
  }

  async organizationForCustomer(customerId: string): Promise<string | null> {
    const account = await this.tx.billingAccount.findUnique({
      where: { stripeCustomerId: customerId },
      select: { organizationId: true },
    });
    return account?.organizationId ?? null;
  }

  /**
   * Stores a retrieved subscription on the organization's row. Idempotent: the same state twice is
   * `unchanged`. Ignored when the customer is not this organization's, when the subscription belongs to
   * another organization, and for a cancellation of a subscription that no longer drives the row (an older
   * subscription, or an operator assignment). Past due starts the grace period once; it ends `graceDays`
   * later. The first trial marks the organization's trial as used.
   */
  async applySubscription(
    organizationId: string,
    sync: StripeSubscriptionSync,
    options: ApplyOptions,
  ): Promise<SyncOutcome> {
    const now = options.now ?? new Date();
    await this.lockOrganization(organizationId);

    const account = await this.tx.billingAccount.findUnique({
      where: { organizationId },
      select: { stripeCustomerId: true, trialUsedAt: true },
    });
    if (account?.stripeCustomerId !== sync.customerId) return 'ignored';
    const elsewhere = await this.tx.organizationSubscription.findFirst({
      where: { stripeSubscriptionId: sync.subscriptionId, organizationId: { not: organizationId } },
      select: { organizationId: true },
    });
    if (elsewhere) return 'ignored';
    if (sync.status === null) return 'unchanged';

    const before = await this.tx.organizationSubscription.findUnique({ where: { organizationId } });
    const sameSubscription = before?.stripeSubscriptionId === sync.subscriptionId;
    if (sync.status === 'CANCELED' && !sameSubscription) return 'ignored';

    const pastDueSince =
      sync.status === 'PAST_DUE'
        ? sameSubscription && before?.status === 'PAST_DUE' && before.pastDueSince
          ? before.pastDueSince
          : now
        : null;
    const data = {
      plan: sync.plan,
      status: sync.status,
      source: 'billing',
      assignedById: null,
      currentPeriodStart: sync.period.start,
      currentPeriodEnd: sync.period.end,
      stripeSubscriptionId: sync.subscriptionId,
      stripePriceId: sync.priceId,
      cancelAtPeriodEnd: sync.status === 'CANCELED' ? false : sync.cancelAtPeriodEnd,
      pastDueSince,
      graceEndsAt: pastDueSince ? new Date(pastDueSince.getTime() + options.graceDays * DAY_MS) : null,
    } as const;

    const trialStarts = sync.status === 'TRIALING' && account.trialUsedAt === null;
    if (trialStarts) {
      await this.tx.billingAccount.update({ where: { organizationId }, data: { trialUsedAt: now } });
    }
    if (before && sameAs(before, data)) return trialStarts ? 'applied' : 'unchanged';

    await this.tx.organizationSubscription.upsert({
      where: { organizationId },
      create: { organizationId, ...data },
      update: data,
    });
    await this.tx.auditLog.create({
      data: {
        organizationId,
        actorType: 'SYSTEM',
        actorUserId: null,
        action: 'billing.subscription_synced',
        targetType: 'organization',
        targetId: organizationId,
        metadata: {
          plan: data.plan,
          status: data.status,
          cancelAtPeriodEnd: data.cancelAtPeriodEnd,
          graceEndsAt: data.graceEndsAt?.toISOString() ?? null,
          previousPlan: before?.plan ?? null,
          previousStatus: before?.status ?? null,
          previousSource: before?.source ?? null,
          stripeSubscriptionId: sync.subscriptionId,
          stripePriceId: sync.priceId,
          stripeEventId: options.eventId ?? null,
        } as Prisma.InputJsonValue,
      },
    });
    return 'applied';
  }
}

function sameAs(row: Record<string, unknown>, data: Record<string, string | boolean | Date | null>): boolean {
  return Object.entries(data).every(([key, value]) => {
    const current = row[key];
    if (value instanceof Date || current instanceof Date) {
      return value instanceof Date && current instanceof Date && value.getTime() === current.getTime();
    }
    return current === value;
  });
}
