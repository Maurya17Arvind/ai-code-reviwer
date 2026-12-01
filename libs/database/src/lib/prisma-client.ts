import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';

export interface CreatePrismaClientOptions {
  readonly databaseUrl: string;
  /** Maximum pool size per process. */
  readonly poolMax?: number;
  /** Milliseconds to wait for a new connection before failing. */
  readonly connectionTimeoutMs?: number;
}

/**
 * Creates a Prisma client backed by the node-postgres driver adapter (Prisma 7 architecture).
 * One client per process; it owns its connection pool and must be disconnected on shutdown.
 */
export function createPrismaClient(options: CreatePrismaClientOptions): PrismaClient {
  const adapter = new PrismaPg({
    connectionString: options.databaseUrl,
    max: options.poolMax ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
  });
  return new PrismaClient({ adapter });
}

export { PrismaClient };

/**
 * A serializable transaction lost to a concurrent one; the client should retry. Prisma reports it as P2034,
 * but through the PostgreSQL driver adapter (Prisma 7) it arrives as a DriverAdapterError whose cause has
 * kind `TransactionWriteConflict` (SQLSTATE 40001). Both forms are recognised.
 */
export function isSerializationConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { code?: unknown; name?: unknown; cause?: { kind?: unknown; originalCode?: unknown } };
  if (e.code === 'P2034') return true;
  return (
    e.name === 'DriverAdapterError' &&
    (e.cause?.kind === 'TransactionWriteConflict' || e.cause?.originalCode === '40001')
  );
}
