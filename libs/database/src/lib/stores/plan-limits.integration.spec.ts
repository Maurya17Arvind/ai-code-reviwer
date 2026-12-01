import { randomUUID } from 'node:crypto';
import { createPrismaClient, isSerializationConflict, type PrismaClient } from '../prisma-client';
import { ConnectionStore } from './connection-store';
import { InvitationStore } from './invitation-store';
import { OrganizationStore, OrganizationStoreError } from './organization-store';

/** Plan limits enforced inside store transactions (ADR-043): exact, and Infinity changes nothing. */
describe('plan limits in stores (integration: PostgreSQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ databaseUrl: process.env['DATABASE_URL'] as string, poolMax: 4 });
  });
  afterAll(async () => prisma?.$disconnect());

  async function setup() {
    const org = await prisma.organization.create({ data: { slug: `lim-${randomUUID().slice(0, 8)}`, name: 'Limits' } });
    const owner = await prisma.user.create({
      data: { email: `lim-${randomUUID().slice(0, 8)}@example.com`, displayName: 'Owner', passwordHash: 'x' },
    });
    await prisma.organizationMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'OWNER' } });
    const connection = await prisma.providerConnection.create({
      data: {
        id: randomUUID(),
        organizationId: org.id,
        provider: 'GITHUB',
        name: `c-${randomUUID().slice(0, 6)}`,
        baseUrl: 'https://api.github.com',
        installationId: String(Math.floor(Math.random() * 1e12)),
      },
    });
    return { org, owner, tenant: { organizationId: org.id }, audit: { actorUserId: owner.id }, connection };
  }

  const isLimit = (e: unknown) => e instanceof OrganizationStoreError && e.code === 'plan_limit';

  it('activates repositories up to the limit, exactly, also under concurrency', async () => {
    const { tenant, audit, org } = await setup();
    const store = new OrganizationStore(prisma);
    const repos = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        prisma.repository.create({
          data: {
            organizationId: org.id,
            provider: 'GITLAB',
            externalId: randomUUID(),
            fullName: `g/r${i}`,
            isActive: false,
          },
        }),
      ),
    );
    const limit = { maxRepositories: 2, message: 'two only' };
    // Three concurrent activations against a limit of two. Serializable transactions abort conflicting ones
    // instead of queueing them (the API answers those with 409 "try again"), so the guarantee is: never more
    // than the limit, and every failure is either the plan limit or a retryable serialization conflict.
    const activate = (id: string) => store.setRepositoryActive(tenant, id, true, audit, limit);
    const results = await Promise.allSettled(repos.slice(0, 3).map((r) => activate(r.id)));
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeLessThanOrEqual(2);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect(isLimit(r.reason) || isSerializationConflict(r.reason)).toBe(true);
      }
    }
    expect(await prisma.repository.count({ where: { organizationId: org.id, isActive: true } })).toBeLessThanOrEqual(2);
    // Retrying one at a time (as a client does after 409) fills exactly up to the limit, then refuses.
    const outcomes: string[] = [];
    for (const r of repos.slice(0, 3)) {
      outcomes.push(
        await activate(r.id).then(
          () => 'ok',
          (e: unknown) => (isLimit(e) ? 'limit' : 'other'),
        ),
      );
    }
    expect(await prisma.repository.count({ where: { organizationId: org.id, isActive: true } })).toBe(2);
    expect(outcomes).toContain('limit');
    expect(outcomes).not.toContain('other');
    const fourth = await store.setRepositoryActive(tenant, repos[3]?.id ?? '', true, audit, limit).catch((e) => e);
    expect(isLimit(fourth)).toBe(true);
    expect((fourth as Error).message).toBe('two only');
    // Re-activating an already active repository, and deactivating, are always allowed.
    const active = await prisma.repository.findFirstOrThrow({ where: { organizationId: org.id, isActive: true } });
    await expect(store.setRepositoryActive(tenant, active.id, true, audit, limit)).resolves.toBeUndefined();
    await store.setRepositoryActive(tenant, active.id, false, audit, limit);
    await expect(store.setRepositoryActive(tenant, repos[3]?.id ?? '', true, audit, limit)).resolves.toBeUndefined();
    // Without a limit (plans not enforced) nothing changes.
    await expect(store.setRepositoryActive(tenant, active.id, true, audit)).resolves.toBeUndefined();
  });

  it('registers repositories over the limit inactive, and keeps active ones active', async () => {
    const { tenant, connection } = await setup();
    const store = new ConnectionStore(prisma);
    const repo = (id: number) => ({ id, fullName: `o/r${id}`, defaultBranch: 'main' });
    await store.syncGitHubRepositories(tenant, connection.id, [repo(1), repo(2), repo(3)], {
      exclusive: false,
      maxRepositories: 2,
    });
    const rows = await prisma.repository.findMany({
      where: { organizationId: tenant.organizationId },
      orderBy: { externalId: 'asc' },
    });
    expect(rows.map((r) => [r.externalId, r.isActive])).toEqual([
      ['1', true],
      ['2', true],
      ['3', false],
    ]);
    // A later sync keeps the active ones active and still does not activate the third.
    await store.syncGitHubRepositories(tenant, connection.id, [repo(1), repo(2), repo(3)], {
      exclusive: false,
      maxRepositories: 2,
    });
    expect(await prisma.repository.count({ where: { organizationId: tenant.organizationId, isActive: true } })).toBe(2);
    // GitLab connect path, unlimited: registered active.
    const created = await store.upsertRepository(tenant, {
      connectionId: connection.id,
      provider: 'GITLAB',
      externalId: '99',
      fullName: 'g/p',
      defaultBranch: 'main',
      webUrl: 'https://gitlab.example/g/p',
    });
    expect(created.isActive).toBe(true);
  });

  it('counts pending invitations as seats, replaces on re-invite, and re-checks members on acceptance', async () => {
    const { tenant, audit, org } = await setup();
    const store = new InvitationStore(prisma);
    const limit = { maxMembers: 3, message: 'three seats' };
    const email = (n: string) => `${n}-${randomUUID().slice(0, 6)}@example.com`;
    const a = await store.create(tenant, { email: email('a'), role: 'MEMBER' }, audit, new Date(), limit);
    await store.create(tenant, { email: email('b'), role: 'MEMBER' }, audit, new Date(), limit); // 1 + 2 = 3
    const over = await store
      .create(tenant, { email: email('c'), role: 'MEMBER' }, audit, new Date(), limit)
      .catch((e) => e);
    expect(isLimit(over)).toBe(true);
    // Re-inviting the same address replaces its invitation instead of taking a new seat.
    await expect(
      store.create(tenant, { email: a.email, role: 'ADMIN' }, audit, new Date(), limit),
    ).resolves.toMatchObject({
      role: 'ADMIN',
    });

    // The plan is lowered to 1 seat after inviting: accepting is refused (members alone are re-checked).
    const pendingToken = 'f'.repeat(64);
    const [pending] = await prisma.organizationInvitation.findMany({
      where: { organizationId: org.id, email: a.email, revokedAt: null },
    });
    await prisma.organizationInvitation.update({ where: { id: pending?.id ?? '' }, data: { tokenHash: pendingToken } });
    const refused = await store
      .acceptWithNewAccount(pendingToken, { displayName: 'A', passwordHash: 'x' }, {}, new Date(), async () => ({
        maxMembers: 1,
        message: 'one seat',
      }))
      .catch((e) => e);
    expect(isLimit(refused)).toBe(true);
    // Nothing was created by the refused acceptance (one transaction).
    expect(await prisma.user.count({ where: { email: a.email } })).toBe(0);
    // With room, the same link works.
    await expect(
      store.acceptWithNewAccount(
        pendingToken,
        { displayName: 'A', passwordHash: 'x' },
        {},
        new Date(),
        async () => limit,
      ),
    ).resolves.toMatchObject({ status: 'accepted' });
  });
});
