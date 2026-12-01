import { OrganizationStoreError } from '@acra/database';
import { ConflictException, HttpException } from '@nestjs/common';
import { toHttpError } from './domain-errors';

function mapped(error: unknown): unknown {
  try {
    toHttpError(error);
  } catch (e) {
    return e;
  }
  return null;
}

describe('toHttpError', () => {
  it('answers 402 with the store message when a plan limit is reached', () => {
    const e = mapped(new OrganizationStoreError('plan_limit', 'Your plan allows 2 active repositories.'));
    expect(e).toBeInstanceOf(HttpException);
    expect((e as HttpException).getStatus()).toBe(402);
    expect((e as HttpException).message).toBe('Your plan allows 2 active repositories.');
  });

  it('asks the client to retry serialization conflicts in both forms Prisma reports them', () => {
    const viaAdapter = Object.assign(new Error('TransactionWriteConflict'), {
      name: 'DriverAdapterError',
      cause: { kind: 'TransactionWriteConflict', originalCode: '40001' },
    });
    expect(mapped(viaAdapter)).toBeInstanceOf(ConflictException);
    expect(mapped(Object.assign(new Error('conflict'), { code: 'P2034' }))).toBeInstanceOf(ConflictException);
  });

  it('rethrows unknown errors unchanged (they become a generic 500)', () => {
    const unknown = new Error('boom');
    expect(mapped(unknown)).toBe(unknown);
  });
});
