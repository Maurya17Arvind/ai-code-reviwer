import { type InvitationRecord, type InvitationStore } from '@acra/database';
import { type MailQueueProducer, type SendMailJob } from '@acra/queue';
import { hashToken } from '@acra/security';
import { ConflictException, ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { ApiConfigSchema } from '../api-config';
import { type AuthContext, type MembershipContext } from '../auth/auth-context';
import { RateLimiter } from '../common/rate-limit/rate-limiter';
import { type PlanLimitsService } from '../plans/plan-limits.service';
import { INVITES_PER_INVITER, INVITES_PER_ORGANIZATION, InvitationsService } from './invitations.service';

const ORG = '0193a0d2-6b1e-7c3a-9f00-0000000000aa';
const AUTH = { userId: 'u-admin', email: 'admin@example.com' } as AuthContext;
const META = { requestId: 'req-i', ipAddress: '203.0.113.5' };

function record(overrides: Partial<InvitationRecord> = {}): InvitationRecord {
  return {
    id: '0193a0d2-6b1e-7c3a-9f00-0000000000bb',
    organizationId: ORG,
    organizationName: 'Acme',
    email: 'new@example.com',
    role: 'MEMBER',
    inviterName: 'Admin',
    createdAt: new Date('2026-11-30T09:00:00Z'),
    expiresAt: new Date('2026-12-03T09:00:00Z'),
    deliveredByEmail: false,
    ...overrides,
  };
}

function setup(mailEnabled: boolean) {
  const tokens: Array<{ id: string; hash: string; emailed: boolean }> = [];
  const store = {
    create: vi.fn(async (_t: unknown, input: { email: string; role: InvitationRecord['role'] }) =>
      record({ email: input.email, role: input.role }),
    ),
    setToken: vi.fn(async (id: string, hash: string, emailed: boolean) => {
      tokens.push({ id, hash, emailed });
      return true;
    }),
    acceptWithNewAccount: vi.fn(),
  };
  const jobs: SendMailJob[] = [];
  const mail = {
    enqueue: vi.fn(async (job: SendMailJob) => {
      jobs.push(job);
      return { jobId: 'x' };
    }),
  };
  const config = ApiConfigSchema.parse({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379/0',
    API_CORS_ORIGINS: 'https://app.example.com',
    MAIL_ENABLED: String(mailEnabled),
  });
  const service = new InvitationsService(
    store as unknown as InvitationStore,
    mail as unknown as MailQueueProducer,
    new RateLimiter(null),
    config,
    { memberLimit: async () => ({ maxMembers: Infinity, message: '' }) } as unknown as PlanLimitsService,
  );
  return { service, store, jobs, tokens };
}

const as = (role: MembershipContext['role']): MembershipContext => ({ organizationId: ORG, role });

describe('InvitationsService (ADR-042)', () => {
  it('with mail: enqueues the invitation by id and returns no link', async () => {
    const { service, jobs, tokens } = setup(true);
    const sent = await service.invite(AUTH, as('ADMIN'), { email: 'new@example.com', role: 'MEMBER' }, META);
    expect(sent).toMatchObject({ emailed: true, link: null, invitation: { email: 'new@example.com' } });
    expect(jobs).toEqual([
      { purpose: 'invitation', invitationId: record().id, correlationId: expect.any(String), requestId: 'req-i' },
    ]);
    expect(tokens).toHaveLength(0); // the worker mints the link
  });

  it('without mail: mints a link shown once, storing only its hash, not marked as e-mailed', async () => {
    const { service, jobs, tokens } = setup(false);
    const sent = await service.invite(AUTH, as('OWNER'), { email: 'new@example.com', role: 'OWNER' }, META);
    expect(jobs).toHaveLength(0);
    const token = /#token=([A-Za-z0-9_-]{43})$/.exec(sent.link?.inviteUrl ?? '')?.[1] ?? '';
    expect(sent.link?.inviteUrl).toBe(`https://app.example.com/invitations/accept#token=${token}`);
    expect(tokens).toEqual([{ id: record().id, hash: hashToken(token), emailed: false }]);
  });

  it('applies the member-management role rules', async () => {
    const { service, store } = setup(true);
    await expect(
      service.invite(AUTH, as('MEMBER'), { email: 'a@example.com', role: 'VIEWER' }, META),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.invite(AUTH, as('ADMIN'), { email: 'a@example.com', role: 'OWNER' }, META)).rejects.toThrow(
      'Only an owner can invite owners',
    );
    expect(store.create).not.toHaveBeenCalled();
  });

  it('limits each organization to a daily budget of invitations', async () => {
    const { service } = setup(true);
    for (let i = 0; i < INVITES_PER_ORGANIZATION; i++) {
      await service.invite(AUTH, as('ADMIN'), { email: `p${i}@example.com`, role: 'VIEWER' }, META);
    }
    const error = await service
      .invite(AUTH, as('ADMIN'), { email: 'one-more@example.com', role: 'VIEWER' }, META)
      .catch((e: unknown) => e);
    expect((error as HttpException).getStatus()).toBe(429);
  });

  it('also limits each account across all its organizations, so creating more organizations does not help', async () => {
    const { service } = setup(true);
    const orgs = Math.ceil(INVITES_PER_INVITER / INVITES_PER_ORGANIZATION);
    for (let i = 0; i < INVITES_PER_INVITER; i++) {
      const org = { organizationId: `org-${i % orgs}`, role: 'OWNER' as const };
      await service.invite(AUTH, org, { email: `p${i}@example.com`, role: 'VIEWER' }, META);
    }
    const fresh = { organizationId: 'org-brand-new', role: 'OWNER' as const };
    const error = await service
      .invite(AUTH, fresh, { email: 'spam@example.com', role: 'VIEWER' }, META)
      .catch((e: unknown) => e);
    expect((error as HttpException).getStatus()).toBe(429);
    expect((error as HttpException).message).toBe('You sent too many invitations today.');
  });

  it('maps link acceptance outcomes: existing accounts must sign in, bad links are 404', async () => {
    const { service, store } = setup(true);
    const input = { token: 'x'.repeat(43), displayName: 'N', password: 'correct horse battery' };
    store.acceptWithNewAccount.mockResolvedValueOnce({ status: 'sign_in_required' });
    await expect(service.acceptWithNewAccount(input, META)).rejects.toBeInstanceOf(ConflictException);
    store.acceptWithNewAccount.mockResolvedValueOnce({ status: 'invalid' });
    await expect(service.acceptWithNewAccount(input, META)).rejects.toBeInstanceOf(NotFoundException);
    store.acceptWithNewAccount.mockResolvedValueOnce({ status: 'accepted', userId: 'u', organizationId: ORG });
    await expect(service.acceptWithNewAccount(input, META)).resolves.toEqual({ organizationId: ORG });
    // The store receives the token's hash and a password hash, never the raw values.
    const [hash, account] = store.acceptWithNewAccount.mock.calls[0] as [string, { passwordHash: string }];
    expect(hash).toBe(hashToken(input.token));
    expect(account.passwordHash).not.toContain(input.password);
  });
});
