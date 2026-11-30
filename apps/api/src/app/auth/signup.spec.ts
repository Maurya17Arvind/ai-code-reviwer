import { type AuthStore, type InvitationStore } from '@acra/database';
import { type MailQueueProducer, type SendMailJob } from '@acra/queue';
import { HttpException, NotFoundException } from '@nestjs/common';
import { ApiConfigSchema, assertConsistentConfig } from '../api-config';
import { RateLimiter } from '../common/rate-limit/rate-limiter';
import { AuthService, SIGNUP_PER_ADDRESS, SIGNUP_PER_IP } from './auth.service';

type Existing = { id: string; hasPassword: boolean } | 'deleted';

function config(signup: boolean, mail: boolean) {
  return ApiConfigSchema.parse({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379/0',
    API_CORS_ORIGINS: 'http://localhost:4300',
    MAIL_ENABLED: String(mail),
    SIGNUP_ENABLED: String(signup),
  });
}

function setup(existing: Record<string, Existing> = {}, flags = { signup: true, mail: true }) {
  const created: Array<{ email: string; displayName: string }> = [];
  const audits: Array<{ action: string; metadata?: Record<string, unknown> }> = [];
  const store = {
    createSignupUser: vi.fn(async (email: string, displayName: string) => {
      const found = existing[email];
      if (found === 'deleted') return null;
      if (found) return { id: found.id, created: false, hasPassword: found.hasPassword };
      created.push({ email, displayName });
      return { id: `new-${created.length}`, created: true, hasPassword: false };
    }),
    audit: vi.fn(async (entry: (typeof audits)[number]) => {
      audits.push(entry);
    }),
  };
  const jobs: SendMailJob[] = [];
  const mail = {
    enqueue: vi.fn(async (job: SendMailJob) => {
      jobs.push(job);
      return { jobId: 'x' };
    }),
  };
  const service = new AuthService(
    store as unknown as AuthStore,
    config(flags.signup, flags.mail),
    new RateLimiter(null),
    mail as unknown as MailQueueProducer,
    { countForEmail: async () => 0 } as unknown as InvitationStore,
  );
  return { service, store, jobs, created, audits };
}

const info = (ip = '203.0.113.9') => ({ ipAddress: ip, userAgent: null, requestId: 'req-s' });

describe('AuthService.signup (ADR-041)', () => {
  it('creates a passwordless account for a new address and mails a verification link', async () => {
    const { service, jobs, created, audits } = setup();
    await expect(service.signup(' New@Example.com ', '  Nia  ', info())).resolves.toBeUndefined();
    expect(created).toEqual([{ email: 'new@example.com', displayName: 'Nia' }]);
    expect(jobs).toEqual([
      { purpose: 'signup_verification', userId: 'new-1', correlationId: expect.any(String), requestId: 'req-s' },
    ]);
    expect(audits[0]).toMatchObject({ action: 'auth.signup_requested', metadata: { newAccount: true } });
  });

  it('sends only a notice to an existing account, and never creates or renames it', async () => {
    const { service, jobs, created } = setup({ 'ana@example.com': { id: 'u-ana', hasPassword: true } });
    await expect(service.signup('ana@example.com', 'Attacker Name', info())).resolves.toBeUndefined();
    expect(created).toHaveLength(0);
    expect(jobs.map((j) => [j.purpose, 'userId' in j ? j.userId : null])).toEqual([['account_exists', 'u-ana']]);
  });

  it('re-sends a verification link to an account that never set a password', async () => {
    const { service, jobs } = setup({ 'inv@example.com': { id: 'u-inv', hasPassword: false } });
    await service.signup('inv@example.com', 'Inv', info());
    expect(jobs.map((j) => [j.purpose, 'userId' in j ? j.userId : null])).toEqual([['signup_verification', 'u-inv']]);
  });

  it('does nothing for the address of a deleted account, with the same result', async () => {
    const { service, jobs } = setup({ 'gone@example.com': 'deleted' });
    await expect(service.signup('gone@example.com', 'Gone', info())).resolves.toBeUndefined();
    expect(jobs).toHaveLength(0);
  });

  it('drops extra sign-ups for one address silently, but answers 429 per client IP', async () => {
    const { service, jobs } = setup();
    for (let i = 0; i < SIGNUP_PER_ADDRESS + 2; i++) {
      await expect(service.signup('same@example.com', 'S', info(`198.51.100.${i}`))).resolves.toBeUndefined();
    }
    expect(jobs).toHaveLength(SIGNUP_PER_ADDRESS);

    const other = setup();
    for (let i = 0; i < SIGNUP_PER_IP; i++) await other.service.signup(`p${i}@example.com`, 'P', info());
    const error = await other.service.signup('q@example.com', 'Q', info()).catch((e: unknown) => e);
    expect((error as HttpException).getStatus()).toBe(429);
  });

  it('is not offered unless both sign-up and mail are enabled', async () => {
    const off = setup({}, { signup: false, mail: true });
    expect(off.service.signupEnabled).toBe(false);
    await expect(off.service.signup('a@example.com', 'A', info())).rejects.toBeInstanceOf(NotFoundException);
    expect(off.store.createSignupUser).not.toHaveBeenCalled();
  });

  it('refuses to start with sign-up on and mail off', () => {
    expect(() => assertConsistentConfig(config(true, false))).toThrow(/needs MAIL_ENABLED/);
    expect(() => assertConsistentConfig(config(true, true))).not.toThrow();
    expect(() => assertConsistentConfig(config(false, false))).not.toThrow();
  });
});
