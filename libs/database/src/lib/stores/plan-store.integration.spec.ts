import { PLANS, UNLIMITED } from '@acra/entitlements';
import { randomUUID } from 'node:crypto';
import { createPrismaClient, type PrismaClient } from '../prisma-client';
import { PlanStore } from './plan-store';

const DAY = 86_400_000;

describe('PlanStore (integration: PostgreSQL)', () => {
  let prisma: PrismaClient;
  let store: PlanStore;

  beforeAll(() => {
    prisma = createPrismaClient({ databaseUrl: process.env['DATABASE_URL'] as string, poolMax: 2 });
    store = new PlanStore(prisma);
  });
  afterAll(async () => prisma?.$disconnect());

  async function organization() {
    return prisma.organization.create({ data: { slug: `plan-${randomUUID().slice(0, 8)}`, name: 'Plans' } });
  }
  async function user() {
    return prisma.user.create({ data: { email: `plan-${randomUUID().slice(0, 8)}@example.com`, displayName: 'P' } });
  }

  it('measures usage from recorded data, only inside the period', async () => {
    const org = await organization();
    const now = new Date('2026-12-15T12:00:00Z');
    const inside = new Date('2026-12-05T08:00:00Z');
    const before = new Date('2026-11-30T23:59:59Z');

    // Repositories: two active, one inactive, one deleted.
    const repo = (data: { isActive?: boolean; deletedAt?: Date }) =>
      prisma.repository.create({
        data: { organizationId: org.id, provider: 'GITLAB', externalId: randomUUID(), fullName: 'g/r', ...data },
      });
    const [active] = await Promise.all([repo({}), repo({}), repo({ isActive: false }), repo({ deletedAt: now })]);

    // Members: two; invitations: one pending, one expired, one accepted, one revoked.
    const [a, b, inviter] = await Promise.all([user(), user(), user()]);
    await prisma.organizationMember.createMany({
      data: [
        { organizationId: org.id, userId: a.id, role: 'OWNER' },
        { organizationId: org.id, userId: b.id, role: 'MEMBER' },
      ],
    });
    const invitation = (data: object) =>
      prisma.organizationInvitation.create({
        data: {
          organizationId: org.id,
          email: `inv-${randomUUID().slice(0, 8)}@example.com`,
          role: 'VIEWER',
          invitedById: inviter.id,
          expiresAt: new Date(now.getTime() + DAY),
          ...data,
        },
      });
    await invitation({});
    await invitation({ expiresAt: new Date(now.getTime() - DAY) });
    await invitation({ acceptedAt: now, acceptedById: b.id });
    await invitation({ revokedAt: now });

    // Reviews: counted statuses inside the period, plus skipped/superseded and one before the period.
    const session = (status: string, createdAt: Date) =>
      prisma.reviewSession.create({
        data: {
          organizationId: org.id,
          repositoryId: active?.id ?? '',
          requestId: 1,
          headSha: 'a'.repeat(40),
          status: status as 'COMPLETED',
          createdAt,
          idempotencyKey: `plan:${randomUUID()}`,
        },
      });
    const counted = await Promise.all(['RUNNING', 'COMPLETED', 'PARTIAL', 'FAILED'].map((s) => session(s, inside)));
    await Promise.all([session('SKIPPED', inside), session('SUPERSEDED', inside), session('COMPLETED', before)]);

    // AI spend: 1.25 + 0.75 USD inside, an unknown cost, and 9 USD before the period.
    const execution = (costMicros: bigint | null, createdAt: Date) =>
      prisma.modelExecution.create({
        data: {
          organizationId: org.id,
          reviewSessionId: counted[0]?.id ?? '',
          provider: 'claude',
          model: 'm',
          status: 'succeeded',
          latencyMs: 1,
          costMicros,
          createdAt,
        },
      });
    await Promise.all([
      execution(1_250_000n, inside),
      execution(750_000n, inside),
      execution(null, inside),
      execution(9_000_000n, before),
    ]);

    const tenant = { organizationId: org.id };
    const unlimited = await store.snapshot(tenant, { enforced: false, now });
    expect(unlimited).toMatchObject({ planId: 'unlimited', entitlements: UNLIMITED, subscription: null });
    expect(unlimited.period).toEqual({
      start: new Date('2026-12-01T00:00:00Z'),
      end: new Date('2027-01-01T00:00:00Z'),
    });
    expect(unlimited.usage).toEqual({ repositories: 2, members: 3, reviews: 4, aiSpendMicros: 2_000_000 });

    const enforced = await store.snapshot(tenant, { enforced: true, now });
    expect(enforced.planId).toBe('free'); // no subscription row
    expect(enforced.limits).toEqual([
      expect.objectContaining({ name: 'repositories', used: 2, limit: 2, state: 'reached' }),
      expect.objectContaining({ name: 'members', used: 3, limit: 3, state: 'reached' }),
      expect.objectContaining({ name: 'reviews', used: 4, limit: 50, state: 'ok' }),
      expect.objectContaining({ name: 'aiSpend', used: 2_000_000, limit: 5_000_000, state: 'ok' }),
    ]);

    // A billing period that starts later excludes the early review and spend.
    await store.assignPlan(tenant, {
      plan: 'team',
      source: 'billing',
      assignedById: null,
      period: { start: new Date('2026-12-10T00:00:00Z'), end: new Date('2027-01-10T00:00:00Z') },
    });
    const billed = await store.snapshot(tenant, { enforced: true, now });
    expect(billed).toMatchObject({ planId: 'team', entitlements: PLANS.team.entitlements });
    expect(billed.usage).toMatchObject({ reviews: 0, aiSpendMicros: 0, repositories: 2, members: 3 });
  });

  it('assigns plans with an audit entry, and canceled subscriptions fall back to free', async () => {
    const org = await organization();
    const admin = await user();
    const tenant = { organizationId: org.id };
    await store.assignPlan(tenant, { plan: 'business', source: 'operator', assignedById: null });
    await store.assignPlan(tenant, { plan: 'team', source: 'operator', assignedById: admin.id }, { requestId: 'r-1' });
    expect(await store.getSubscription(tenant)).toMatchObject({ plan: 'team', status: 'ACTIVE', source: 'operator' });

    const audits = await prisma.auditLog.findMany({
      where: { organizationId: org.id, action: 'plan.assigned' },
      orderBy: { createdAt: 'asc' },
    });
    expect(audits.map((a) => [a.actorType, a.actorUserId])).toEqual([
      ['SYSTEM', null],
      ['USER', admin.id],
    ]);
    expect(audits[1]?.metadata).toMatchObject({ plan: 'team', previousPlan: 'business', source: 'operator' });
    expect(audits[1]?.requestId).toBe('r-1');

    await store.assignPlan(tenant, { plan: 'team', source: 'billing', assignedById: null, status: 'CANCELED' });
    expect((await store.snapshot(tenant, { enforced: true })).planId).toBe('free');
  });

  it('rejects plans, sources and periods outside the CHECK constraints', async () => {
    const org = await organization();
    const insert = (data: object) =>
      prisma.organizationSubscription.create({
        data: { organizationId: org.id, plan: 'team', source: 'operator', ...data },
      });
    await expect(insert({ plan: 'enterprise' })).rejects.toThrow();
    await expect(insert({ source: 'manual' })).rejects.toThrow();
    await expect(insert({ currentPeriodStart: new Date() })).rejects.toThrow();
    const t = new Date();
    await expect(insert({ currentPeriodStart: t, currentPeriodEnd: t })).rejects.toThrow();
    await expect(insert({})).resolves.toBeDefined();
  });
});
