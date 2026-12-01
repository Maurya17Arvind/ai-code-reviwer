import { type MemberLimit, PlanStore, type TenantContext } from '@acra/database';
import { limitMessage } from '@acra/entitlements';
import { Inject, Injectable } from '@nestjs/common';
import { API_CONFIG, type ApiConfig } from '../api-config';

/**
 * Turns an organization's plan into the limits that stores enforce inside their transactions (ADR-043).
 * With PLANS_ENFORCED=false every limit is Infinity, so nothing changes for self-hosted installations.
 */
@Injectable()
export class PlanLimitsService {
  constructor(
    @Inject(PlanStore) private readonly plans: PlanStore,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  get enforced(): boolean {
    return this.config.PLANS_ENFORCED;
  }

  async repositoryLimit(tenant: TenantContext): Promise<{ maxRepositories: number; message: string }> {
    const { maxRepositories } = await this.plans.entitlementsFor(tenant, this.enforced);
    return { maxRepositories, message: limitMessage('repositories', maxRepositories) };
  }

  async memberLimit(tenant: TenantContext): Promise<MemberLimit> {
    const { maxMembers } = await this.plans.entitlementsFor(tenant, this.enforced);
    return { maxMembers, message: limitMessage('members', maxMembers) };
  }
}
