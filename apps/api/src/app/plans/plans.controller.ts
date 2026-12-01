import { PlanStore, type PlanSnapshot } from '@acra/database';
import { PLANS } from '@acra/entitlements';
import { type PlanResponse } from '@acra/shared-contracts';
import { Controller, Get, Header, Inject, UseGuards } from '@nestjs/common';
import { CurrentMembership, type MembershipContext } from '../auth/auth-context';
import { OrganizationGuard } from '../auth/guards';
import { tenant } from '../organizations/organizations.service';
import { PlanLimitsService } from './plan-limits.service';

/** Converts a snapshot to the API shape: unlimited values become null (JSON has no Infinity). */
export function toPlanResponse(snapshot: PlanSnapshot): PlanResponse {
  return {
    planId: snapshot.planId,
    planName: snapshot.planId === 'unlimited' ? 'Unlimited' : PLANS[snapshot.planId].name,
    enforced: snapshot.enforced,
    status: snapshot.subscription?.status ?? null,
    source: snapshot.subscription?.source ?? null,
    period: { start: snapshot.period.start.toISOString(), end: snapshot.period.end.toISOString() },
    fixProposals: snapshot.entitlements.fixProposals,
    limits: snapshot.limits.map((l) => ({ ...l })),
  };
}

/** An organization's plan and usage (ADR-043). Every member may see it; limits are enforced server-side. */
@Controller('v1/organizations/:orgId/plan')
@UseGuards(OrganizationGuard)
export class PlansController {
  constructor(
    @Inject(PlanStore) private readonly plans: PlanStore,
    @Inject(PlanLimitsService) private readonly limits: PlanLimitsService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@CurrentMembership() membership: MembershipContext): Promise<PlanResponse> {
    return toPlanResponse(await this.plans.snapshot(tenant(membership), { enforced: this.limits.enforced }));
  }
}
