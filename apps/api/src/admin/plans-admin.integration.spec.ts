import { ConnectionStore, createPrismaClient, PlanStore, type PrismaClient } from '@acra/database';
import { PLANS } from '@acra/entitlements';
import { randomUUID } from 'node:crypto';
import { assignPlan, formatPlan, PlansAdminError, showPlan } from './plans-admin';

describe('plans-admin (integration: PostgreSQL)', () => {
  let prisma: PrismaClient;
  let slug: string;
  const deps = (enforced: boolean) => ({
    connections: new ConnectionStore(prisma),
    plans: new PlanStore(prisma),
    enforced,
  });

  beforeAll(async () => {
    prisma = createPrismaClient({ databaseUrl: process.env['DATABASE_URL'] as string, poolMax: 2 });
    slug = `ops-${randomUUID().slice(0, 8)}`;
    await prisma.organization.create({ data: { slug, name: 'Ops Plan' } });
  });
  afterAll(async () => prisma?.$disconnect());

  it('assigns a plan as the platform, audited, and shows it with usage', async () => {
    const { subscription, notes } = await assignPlan(deps(true), { slug, plan: 'team' });
    expect(subscription).toMatchObject({ plan: 'team', status: 'ACTIVE', source: 'operator' });
    expect(notes).toEqual([]);

    const org = await prisma.organization.findUniqueOrThrow({ where: { slug } });
    const audit = await prisma.auditLog.findFirst({ where: { organizationId: org.id, action: 'plan.assigned' } });
    expect(audit).toMatchObject({ actorType: 'SYSTEM', actorUserId: null });
    expect(audit?.metadata).toMatchObject({ plan: 'team', source: 'operator', previousPlan: null });

    const snapshot = await showPlan(deps(true), slug);
    expect(snapshot).toMatchObject({ planId: 'team', entitlements: PLANS.team.entitlements });
    const report = formatPlan(slug, snapshot);
    expect(report[0]).toBe(`Organization ${slug}: Team`);
    expect(report[1]).toBe('Subscription: team · ACTIVE · set by operator');
    expect(report.some((l) => /reviews\s+0 of 1000\s+ok/.test(l))).toBe(true);
    expect(report.some((l) => l.includes('US$ 0.00 of US$ 200.00'))).toBe(true);
  });

  it('explains when the plan has no effect yet, and what canceled means', async () => {
    const off = await assignPlan(deps(false), { slug, plan: 'business' });
    expect(off.notes[0]).toContain('PLANS_ENFORCED=false');
    const canceled = await assignPlan(deps(true), { slug, plan: 'business', status: 'CANCELED' });
    expect(canceled.notes).toEqual(["A canceled subscription uses the Free plan's limits."]);
    expect((await showPlan(deps(true), slug)).planId).toBe('free');
    expect(formatPlan(slug, await showPlan(deps(false), slug))[0]).toContain('plans not enforced');
  });

  it('refuses unknown plans, statuses and organizations without changing anything', async () => {
    await expect(assignPlan(deps(true), { slug, plan: 'enterprise' })).rejects.toThrow(
      'Unknown plan "enterprise". Plans: free, team, business',
    );
    await expect(assignPlan(deps(true), { slug, plan: 'team', status: 'PAUSED' })).rejects.toBeInstanceOf(
      PlansAdminError,
    );
    await expect(assignPlan(deps(true), { slug: 'no-such-org', plan: 'team' })).rejects.toThrow(
      'Organization "no-such-org" not found',
    );
    expect((await showPlan(deps(true), slug)).subscription?.status).toBe('CANCELED'); // unchanged
  });
});
