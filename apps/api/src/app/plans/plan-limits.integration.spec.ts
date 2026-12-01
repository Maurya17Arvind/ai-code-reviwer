import { loadEnv } from '@acra/configuration';
import { AuthStore, createPrismaClient, type PrismaClient } from '@acra/database';
import { ApiErrorSchema, PlanResponseSchema, SessionResponseSchema } from '@acra/shared-contracts';
import { type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import { ApiConfigSchema } from '../api-config';
import { AppModule } from '../app.module';
import { hashPassword } from '../auth/password';
import { APP_OPTIONS, configureApp } from '../configure-app';

const PASSWORD = 'correct horse battery staple';

/** Plan limits through HTTP with PLANS_ENFORCED=true (ADR-043). The other suites cover it switched off. */
describe('Plan limits (integration: API with plans enforced)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let baseUrl: string;
  let cookie = '';
  let csrf = '';
  let orgId = '';

  async function call(method: string, path: string, body?: unknown) {
    const response = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json', cookie, ...(method === 'GET' ? {} : { 'x-csrf-token': csrf }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
  }

  beforeAll(async () => {
    const config = loadEnv(ApiConfigSchema, {
      ...process.env,
      API_CORS_ORIGINS: 'http://localhost:4300',
      PLANS_ENFORCED: 'true',
      MAIL_ENABLED: 'false',
      SIGNUP_ENABLED: 'false',
    });
    app = await NestFactory.create(AppModule.forRoot(config), APP_OPTIONS);
    configureApp(app, config);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    prisma = createPrismaClient({ databaseUrl: config.DATABASE_URL, poolMax: 2 });

    const email = `plans-${randomUUID().slice(0, 8)}@example.com`;
    const user = await new AuthStore(prisma).ensureUser(email, 'Plan Owner');
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(PASSWORD) } });
    const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    csrf = SessionResponseSchema.parse(await login.json()).csrfToken;
    const org = await call('POST', '/organizations', { name: 'Free Org', slug: `free-${randomUUID().slice(0, 8)}` });
    orgId = (org.body as { id: string }).id;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
  });

  it('activates repositories up to the free plan limit, then answers 402 with the reason', async () => {
    const repos = await Promise.all(
      [1, 2, 3].map((i) =>
        prisma.repository.create({
          data: {
            organizationId: orgId,
            provider: 'GITLAB',
            externalId: randomUUID(),
            fullName: `g/r${i}`,
            isActive: false,
          },
        }),
      ),
    );
    const activate = (id: string) => call('PATCH', `/organizations/${orgId}/repositories/${id}`, { isActive: true });
    expect((await activate(repos[0]?.id ?? '')).status).toBe(200);
    expect((await activate(repos[1]?.id ?? '')).status).toBe(200);
    const refused = await activate(repos[2]?.id ?? '');
    expect(refused.status).toBe(402);
    expect(ApiErrorSchema.parse(refused.body).message).toBe(
      'Your plan allows 2 active repositories. Deactivate one or upgrade the plan.',
    );
    expect((await prisma.repository.findUniqueOrThrow({ where: { id: repos[2]?.id ?? '' } })).isActive).toBe(false);

    // Deactivating frees the slot.
    expect(
      (await call('PATCH', `/organizations/${orgId}/repositories/${repos[0]?.id}`, { isActive: false })).status,
    ).toBe(200);
    expect((await activate(repos[2]?.id ?? '')).status).toBe(200);
  });

  it('counts pending invitations against the member limit (free: 3 including the owner)', async () => {
    const invite = (n: number) =>
      call('POST', `/organizations/${orgId}/invitations`, {
        email: `seat${n}-${randomUUID().slice(0, 6)}@example.com`,
        role: 'VIEWER',
      });
    expect((await invite(1)).status).toBe(201);
    expect((await invite(2)).status).toBe(201);
    const refused = await invite(3);
    expect(refused.status).toBe(402);
    expect(ApiErrorSchema.parse(refused.body).message).toContain('3 members, including pending invitations');
  });

  it('reports the plan and usage the limits were enforced with', async () => {
    const plan = PlanResponseSchema.parse((await call('GET', `/organizations/${orgId}/plan`)).body);
    expect(plan).toMatchObject({ planId: 'free', planName: 'Free', enforced: true, status: null, fixProposals: false });
    expect(plan.limits).toEqual([
      { name: 'repositories', used: 2, limit: 2, fraction: 1, state: 'reached' },
      { name: 'members', used: 3, limit: 3, fraction: 1, state: 'reached' },
      { name: 'reviews', used: 0, limit: 50, fraction: 0, state: 'ok' },
      { name: 'aiSpend', used: 0, limit: 5_000_000, fraction: 0, state: 'ok' },
    ]);
    expect(new Date(plan.period.end).getTime() - new Date(plan.period.start).getTime()).toBeGreaterThan(
      27 * 86_400_000,
    );
  });

  it('applies a higher plan as soon as an operator assigns it', async () => {
    await prisma.organizationSubscription.create({
      data: { organizationId: orgId, plan: 'team', source: 'operator' },
    });
    const invite = await call('POST', `/organizations/${orgId}/invitations`, {
      email: `after-upgrade-${randomUUID().slice(0, 6)}@example.com`,
      role: 'VIEWER',
    });
    expect(invite.status).toBe(201);
    const plan = PlanResponseSchema.parse((await call('GET', `/organizations/${orgId}/plan`)).body);
    expect(plan).toMatchObject({ planId: 'team', source: 'operator', status: 'ACTIVE', fixProposals: true });
  });
});
