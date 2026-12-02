import { randomUUID } from 'node:crypto';
import { createPrismaClient, type PrismaClient } from '../prisma-client';
import { BillingStore, type StripeSubscriptionSync } from './billing-store';
import { MaintenanceStore } from './maintenance-store';
import { PlanStore } from './plan-store';

const DAY = 86_400_000;
const GRACE = { graceDays: 7 };

describe('BillingStore (integration: PostgreSQL)', () => {
  let prisma: PrismaClient;
  let billing: BillingStore;
  let plans: PlanStore;

  beforeAll(() => {
    prisma = createPrismaClient({ databaseUrl: process.env['DATABASE_URL'] as string, poolMax: 4 });
    billing = new BillingStore(prisma);
    plans = new PlanStore(prisma);
  });
  afterAll(async () => prisma?.$disconnect());

  const suffix = () => randomUUID().replaceAll('-', '').slice(0, 12);

  /** An organization with a Stripe customer. */
  async function customerOrg() {
    const org = await prisma.organization.create({ data: { slug: `bill-${suffix()}`, name: 'Billing' } });
    const tenant = { organizationId: org.id };
    const account = await billing.saveCustomer(tenant, { customerId: `cus_${suffix()}`, livemode: false });
    return { org, tenant, customerId: account.stripeCustomerId };
  }

  function sync(customerId: string, overrides: Partial<StripeSubscriptionSync> = {}): StripeSubscriptionSync {
    return {
      subscriptionId: 'sub_default',
      customerId,
      plan: 'team',
      status: 'ACTIVE',
      period: { start: new Date('2026-12-01T00:00:00Z'), end: new Date('2027-01-01T00:00:00Z') },
      priceId: 'price_team_m',
      cancelAtPeriodEnd: false,
      ...overrides,
    };
  }

  const event = (type = 'customer.subscription.updated') => ({ id: `evt_${suffix()}`, type, livemode: false });

  it('keeps one customer per organization and mode, and replaces a test customer by a live one', async () => {
    const { tenant, customerId } = await customerOrg();
    expect(await billing.saveCustomer(tenant, { customerId: `cus_${suffix()}`, livemode: false })).toMatchObject({
      stripeCustomerId: customerId,
    });
    await prisma.billingAccount.update({
      where: { organizationId: tenant.organizationId },
      data: { trialUsedAt: new Date() },
    });
    const live = await billing.saveCustomer(tenant, { customerId: `cus_live${suffix()}`, livemode: true });
    expect(live).toMatchObject({ livemode: true, trialUsedAt: null });
    expect(live.stripeCustomerId).not.toBe(customerId);
  });

  it('applies a subscription idempotently and marks the trial as used once', async () => {
    const { tenant, customerId } = await customerOrg();
    const subscriptionId = `sub_${suffix()}`;
    const trial = sync(customerId, { subscriptionId, status: 'TRIALING' });
    const now = new Date('2026-12-01T10:00:00Z');

    expect(await billing.applySubscription(tenant.organizationId, trial, { ...GRACE, now, eventId: 'evt_1' })).toBe(
      'applied',
    );
    expect(await billing.applySubscription(tenant.organizationId, trial, GRACE)).toBe('unchanged');
    expect(await billing.getAccount(tenant)).toMatchObject({ trialUsedAt: now });
    expect(await plans.getSubscription(tenant)).toMatchObject({
      plan: 'team',
      status: 'TRIALING',
      source: 'billing',
      currentPeriodStart: trial.period.start,
      currentPeriodEnd: trial.period.end,
      cancelAtPeriodEnd: false,
    });
    expect(await billing.currentStripeSubscription(tenant)).toEqual({ id: subscriptionId, status: 'TRIALING' });

    // Upgrade and a scheduled cancellation are applied; each change is audited once.
    const upgraded = { ...trial, status: 'ACTIVE' as const, plan: 'business' as const, priceId: 'price_biz_m' };
    expect(await billing.applySubscription(tenant.organizationId, upgraded, GRACE)).toBe('applied');
    expect(
      await billing.applySubscription(tenant.organizationId, { ...upgraded, cancelAtPeriodEnd: true }, GRACE),
    ).toBe('applied');
    const audits = await prisma.auditLog.findMany({
      where: { organizationId: tenant.organizationId, action: 'billing.subscription_synced' },
      orderBy: { createdAt: 'asc' },
    });
    expect(audits.map((a) => a.metadata)).toEqual([
      expect.objectContaining({ plan: 'team', status: 'TRIALING', previousPlan: null, stripeEventId: 'evt_1' }),
      expect.objectContaining({ plan: 'business', status: 'ACTIVE', previousPlan: 'team', cancelAtPeriodEnd: false }),
      expect.objectContaining({ plan: 'business', cancelAtPeriodEnd: true }),
    ]);
    expect(audits.every((a) => a.actorType === 'SYSTEM')).toBe(true);
  });

  it('ignores subscriptions of other customers or organizations, and keeps state while incomplete', async () => {
    const a = await customerOrg();
    const b = await customerOrg();
    const subscriptionId = `sub_${suffix()}`;
    expect(
      await billing.applySubscription(a.tenant.organizationId, sync(b.customerId, { subscriptionId }), GRACE),
    ).toBe('ignored');
    expect(
      await billing.applySubscription(a.tenant.organizationId, sync(a.customerId, { subscriptionId }), GRACE),
    ).toBe('applied');
    // The same subscription id can never drive a second organization (even with a matching customer).
    await prisma.billingAccount.update({
      where: { organizationId: b.tenant.organizationId },
      data: { stripeCustomerId: `cus_${suffix()}` },
    });
    const bCustomer = (await billing.getAccount(b.tenant))?.stripeCustomerId ?? '';
    expect(await billing.applySubscription(b.tenant.organizationId, sync(bCustomer, { subscriptionId }), GRACE)).toBe(
      'ignored',
    );

    const incomplete = sync(a.customerId, { subscriptionId, status: null, plan: 'business' });
    expect(await billing.applySubscription(a.tenant.organizationId, incomplete, GRACE)).toBe('unchanged');
    expect(await plans.getSubscription(a.tenant)).toMatchObject({ plan: 'team', status: 'ACTIVE' });
    expect(await plans.getSubscription(b.tenant)).toBeNull();
  });

  it('keeps the plan through the grace period of a failed payment, then applies Free limits', async () => {
    const { tenant, customerId } = await customerOrg();
    const subscriptionId = `sub_${suffix()}`;
    const failedAt = new Date('2026-12-05T09:00:00Z');
    const pastDue = sync(customerId, { subscriptionId, status: 'PAST_DUE' });
    await billing.applySubscription(tenant.organizationId, pastDue, { ...GRACE, now: failedAt });
    // A later retry that fails again does not restart the grace period.
    expect(
      await billing.applySubscription(tenant.organizationId, pastDue, {
        ...GRACE,
        now: new Date(failedAt.getTime() + 3 * DAY),
      }),
    ).toBe('unchanged');
    const graceEndsAt = new Date(failedAt.getTime() + 7 * DAY);
    expect(await plans.getSubscription(tenant)).toMatchObject({ pastDueSince: failedAt, graceEndsAt });

    const at = (t: Date) => plans.snapshot(tenant, { enforced: true, now: t });
    expect((await at(new Date(graceEndsAt.getTime() - 1))).planId).toBe('team');
    expect((await at(graceEndsAt)).planId).toBe('free');
    expect(await plans.entitlementsFor(tenant, true, graceEndsAt)).toMatchObject({ maxRepositories: 2 });
    expect((await at(graceEndsAt)).subscription).toMatchObject({ plan: 'team', status: 'PAST_DUE' });

    // The payment succeeds: grace is cleared and the plan applies again.
    await billing.applySubscription(tenant.organizationId, { ...pastDue, status: 'ACTIVE' }, GRACE);
    expect(await plans.getSubscription(tenant)).toMatchObject({
      status: 'ACTIVE',
      pastDueSince: null,
      graceEndsAt: null,
    });
    expect((await at(new Date(graceEndsAt.getTime() + DAY))).planId).toBe('team');
  });

  it('applies the cancellation of the current subscription only; an operator assignment survives the old one', async () => {
    const { tenant, customerId } = await customerOrg();
    const current = sync(customerId, { subscriptionId: `sub_${suffix()}` });
    await billing.applySubscription(tenant.organizationId, current, GRACE);

    const older = sync(customerId, { subscriptionId: `sub_${suffix()}`, status: 'CANCELED' });
    expect(await billing.applySubscription(tenant.organizationId, older, GRACE)).toBe('ignored');
    expect((await plans.snapshot(tenant, { enforced: true })).planId).toBe('team');

    const canceled = { ...current, status: 'CANCELED' as const, cancelAtPeriodEnd: true };
    expect(await billing.applySubscription(tenant.organizationId, canceled, GRACE)).toBe('applied');
    expect(await plans.getSubscription(tenant)).toMatchObject({ status: 'CANCELED', cancelAtPeriodEnd: false });
    expect((await plans.snapshot(tenant, { enforced: true })).planId).toBe('free');

    // Re-subscribe, then an operator assigns a plan: the row stops following Stripe.
    const next = sync(customerId, { subscriptionId: `sub_${suffix()}` });
    await billing.applySubscription(tenant.organizationId, next, GRACE);
    await plans.assignPlan(tenant, { plan: 'business', assignedById: null });
    expect(await billing.currentStripeSubscription(tenant)).toBeNull();
    expect(await billing.applySubscription(tenant.organizationId, { ...next, status: 'CANCELED' }, GRACE)).toBe(
      'ignored',
    );
    expect(await plans.getSubscription(tenant)).toMatchObject({ plan: 'business', source: 'operator' });
    const audit = await prisma.auditLog.findFirst({
      where: { organizationId: tenant.organizationId, action: 'plan.assigned' },
    });
    expect(audit?.metadata).toMatchObject({ previousSource: 'billing', source: 'operator' });
  });

  it('processes an event at most once, and not at all when the work fails', async () => {
    const { tenant, customerId } = await customerOrg();
    const e = event();
    let runs = 0;
    const work = async () => {
      runs++;
      return { organizationId: tenant.organizationId, outcome: 'applied' as const };
    };

    await expect(
      billing.processEvent(e, async () => {
        throw new Error('Stripe unavailable');
      }),
    ).rejects.toThrow('Stripe unavailable');
    expect(await prisma.stripeEvent.findUnique({ where: { id: e.id } })).toBeNull();

    expect(await billing.processEvent(e, work)).toEqual({
      duplicate: false,
      organizationId: tenant.organizationId,
      outcome: 'applied',
    });
    expect(await billing.processEvent(e, work)).toEqual({ duplicate: true });
    expect(runs).toBe(1);
    expect(await prisma.stripeEvent.findUnique({ where: { id: e.id } })).toMatchObject({
      type: 'customer.subscription.updated',
      outcome: 'applied',
      organizationId: tenant.organizationId,
    });

    // Concurrent deliveries of one event: exactly one runs, the others are duplicates.
    const concurrent = event();
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        billing.processEvent(concurrent, async (tx) => {
          await tx.lockOrganization(tenant.organizationId);
          await new Promise((r) => setTimeout(r, 100));
          const outcome = await tx.applySubscription(
            tenant.organizationId,
            sync(customerId, { subscriptionId: `sub_${suffix()}` }),
            GRACE,
          );
          return { organizationId: tenant.organizationId, outcome };
        }),
      ),
    );
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
  });

  it('serialises the work of different events for one organization', async () => {
    const { tenant, customerId } = await customerOrg();
    expect(
      await billing.processEvent(event(), async (tx) => ({
        organizationId: await tx.organizationForCustomer(customerId),
        outcome: 'unchanged',
      })),
    ).toMatchObject({ organizationId: tenant.organizationId });

    const timeline: string[] = [];
    await Promise.all(
      ['a', 'b'].map((name) =>
        billing.processEvent(event(), async (tx) => {
          await tx.lockOrganization(tenant.organizationId);
          timeline.push(`${name}:start`);
          await new Promise((r) => setTimeout(r, 150));
          timeline.push(`${name}:end`);
          return { organizationId: tenant.organizationId, outcome: 'unchanged' };
        }),
      ),
    );
    // Whichever ran first finished before the other started.
    expect(timeline[0]?.split(':')[0]).toBe(timeline[1]?.split(':')[0]);
  });

  it('purges processed events after the retention period', async () => {
    const old = event();
    await billing.processEvent(old, async () => ({ organizationId: null, outcome: 'ignored' }));
    await prisma.stripeEvent.update({ where: { id: old.id }, data: { processedAt: new Date('2020-01-01T00:00:00Z') } });
    const fresh = event();
    await billing.processEvent(fresh, async () => ({ organizationId: null, outcome: 'ignored' }));

    const result = await new MaintenanceStore(prisma).run({
      now: new Date(),
      stuckAfterMs: 365 * DAY,
      retentionMs: 7 * DAY,
    });
    expect(result.stripeEventsPurged).toBeGreaterThanOrEqual(1);
    expect(await prisma.stripeEvent.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await prisma.stripeEvent.findUnique({ where: { id: fresh.id } })).not.toBeNull();
  });

  it('rejects billing rows outside the CHECK constraints', async () => {
    const { org } = await customerOrg();
    const insert = (data: object) =>
      prisma.organizationSubscription.create({
        data: {
          organizationId: org.id,
          plan: 'team',
          source: 'billing',
          stripeSubscriptionId: `sub_${suffix()}`,
          ...data,
        },
      });
    await expect(insert({ stripeSubscriptionId: null })).rejects.toThrow(); // billing without a subscription
    await expect(insert({ source: 'operator' })).rejects.toThrow(); // operator with a subscription
    await expect(insert({ pastDueSince: new Date() })).rejects.toThrow(); // grace without an end
    await expect(insert({ pastDueSince: new Date(), graceEndsAt: new Date(Date.now() - DAY) })).rejects.toThrow();
    await expect(insert({ stripeSubscriptionId: 'cus_wrong' })).rejects.toThrow();
    await expect(insert({ stripePriceId: 'prod_wrong' })).rejects.toThrow();
    await expect(
      prisma.billingAccount.create({ data: { organizationId: org.id, stripeCustomerId: 'sub_x', livemode: false } }),
    ).rejects.toThrow();
    await expect(
      prisma.stripeEvent.create({ data: { id: 'evt_x', type: 't', livemode: false, outcome: 'maybe' } }),
    ).rejects.toThrow();
    await expect(insert({})).resolves.toBeDefined();
  });
});
