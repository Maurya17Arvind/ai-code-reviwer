import { isSerializationConflict, OrganizationStoreError } from '@acra/database';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { ApprovalAdminError } from '../../admin/approvals-admin';

/**
 * Maps domain/store errors to HTTP errors. Messages of these errors are written by us (never
 * driver or provider output), so they are safe to show. Anything else is rethrown and becomes a
 * generic 500 in AllExceptionsFilter.
 */
export function toHttpError(error: unknown): never {
  if (error instanceof HttpException) throw error;
  if (error instanceof OrganizationStoreError) {
    switch (error.code) {
      case 'not_found':
        throw new NotFoundException(error.message);
      case 'last_owner':
        throw new ConflictException(error.message);
      case 'slug_taken':
      case 'already_member':
        throw new ConflictException(error.message);
      case 'plan_limit':
        // 402: the request is valid, but the organization's plan does not allow more (ADR-043).
        throw new HttpException(error.message, HttpStatus.PAYMENT_REQUIRED);
    }
  }
  if (error instanceof ApprovalAdminError) {
    if (/not found/i.test(error.message)) throw new NotFoundException(error.message);
    if (/not a member|may not approve|human user/i.test(error.message)) throw new ForbiddenException(error.message);
    if (/concurrently|newer commit|expired|no longer|request that is|commit changed/i.test(error.message))
      throw new ConflictException(error.message);
    throw new BadRequestException(error.message);
  }
  // Serializable transaction conflict (concurrent role changes, plan limits): ask the client to retry.
  // Through the driver adapter this is not a P2034 but a DriverAdapterError (see isSerializationConflict).
  if (isSerializationConflict(error)) {
    throw new ConflictException('The data was changed concurrently. Please try again.');
  }
  throw error;
}

/** Runs an operation and converts known domain errors. */
export async function mapErrors<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    return toHttpError(error);
  }
}
