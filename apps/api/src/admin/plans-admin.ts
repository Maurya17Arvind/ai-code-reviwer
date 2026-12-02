import { type ConnectionStore, type PlanSnapshot, type PlanStore, type SubscriptionRecord } from '@acra/database';
import { isPlanId, type PlanId, PLAN_IDS, PLANS, type SubscriptionStatus } from '@acra/entitlements';

/** Operator plan management (ADR-043). With Stripe billing (ADR-044), paying organizations follow Stripe. */
export interface PlansAdminDeps {
  readonly connections: Pick<ConnectionStore, 'findOrganization'>;
  readonly plans: Pick<PlanStore, 'assignPlan' | 'getSubscription' | 'snapshot'>;
  /** PLANS_ENFORCED of this installation. */
  readonly enforced: boolean;
}

export class PlansAdminError extends Error {
  override readonly name = 'PlansAdminError';
}

export const SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = ['ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELED'];

async function tenantFor(deps: PlansAdminDeps, slug: string) {
  const tenant = await deps.connections.findOrganization(slug);
  if (!tenant) throw new PlansAdminError(`Organization "${slug}" not found`);
  return tenant;
}

/** Assigns a plan as an operator (audited with the platform as actor). */
export async function assignPlan(
  deps: PlansAdminDeps,
  input: { slug: string; plan: string; status?: string },
): Promise<{ subscription: SubscriptionRecord; notes: string[] }> {
  if (!isPlanId(input.plan)) {
    throw new PlansAdminError(`Unknown plan "${input.plan}". Plans: ${PLAN_IDS.join(', ')}`);
  }
  const status = (input.status ?? 'ACTIVE') as SubscriptionStatus;
  if (!SUBSCRIPTION_STATUSES.includes(status)) {
    throw new PlansAdminError(`Unknown status "${input.status}". Statuses: ${SUBSCRIPTION_STATUSES.join(', ')}`);
  }
  const tenant = await tenantFor(deps, input.slug);
  const previous = await deps.plans.getSubscription(tenant);
  const subscription = await deps.plans.assignPlan(tenant, { plan: input.plan as PlanId, status, assignedById: null });
  const notes: string[] = [];
  if (previous?.source === 'billing') {
    notes.push(
      'This organization was billed through Stripe. The assignment replaces the Stripe-driven plan, but a later ' +
        'change to its Stripe subscription (renewal, upgrade) sets the plan again. Cancel the subscription in ' +
        'Stripe first if the assigned plan should stay.',
    );
  }
  if (!deps.enforced) {
    notes.push('Plans are not enforced on this installation (PLANS_ENFORCED=false): the plan applies once it is on.');
  }
  if (status === 'CANCELED') notes.push(`A canceled subscription uses the ${PLANS.free.name} plan's limits.`);
  return { subscription, notes };
}

/** Plan, period and usage of an organization, as the dashboard shows it. */
export async function showPlan(deps: PlansAdminDeps, slug: string): Promise<PlanSnapshot> {
  return deps.plans.snapshot(await tenantFor(deps, slug), { enforced: deps.enforced });
}

/** Plain-text report of a snapshot for the terminal. */
export function formatPlan(slug: string, snapshot: PlanSnapshot): string[] {
  const money = (micros: number) => `US$ ${(micros / 1_000_000).toFixed(2)}`;
  const value = (name: string, n: number) => (name === 'aiSpend' ? money(n) : String(n));
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const name = snapshot.planId === 'unlimited' ? 'Unlimited' : PLANS[snapshot.planId].name;
  const lines = [
    `Organization ${slug}: ${name}${snapshot.enforced ? '' : ' (plans not enforced on this installation)'}`,
    `Subscription: ${
      snapshot.subscription
        ? `${snapshot.subscription.plan} · ${snapshot.subscription.status} · set by ${snapshot.subscription.source}`
        : 'none (default plan)'
    }`,
    `Period: ${day(snapshot.period.start)} to ${day(new Date(snapshot.period.end.getTime() - 1))}`,
    `Fix proposals: ${snapshot.entitlements.fixProposals ? 'included' : 'not included'}`,
  ];
  for (const l of snapshot.limits) {
    const limit = l.limit === null ? 'unlimited' : value(l.name, l.limit);
    lines.push(`  ${l.name.padEnd(13)} ${value(l.name, l.used).padStart(12)} of ${limit.padEnd(12)} ${l.state}`);
  }
  return lines;
}
