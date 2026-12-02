# ADR-043: Plans and entitlements as code, enforced where the work happens

**Status:** Accepted (Phase 10) · 2026-12-01

## Context

Phase 9 lets anyone create an account and an organization. Every organization can therefore connect unlimited
repositories, invite unlimited people and spend unlimited AI credit, all paid for by the platform. A SaaS needs
plans that bound this, before any billing exists (Phase 11), so the limits can be tested and operated on their
own.

Two kinds of installation must keep working:

- **Self-hosted**, where the operator pays for everything and wants no limits.
- **SaaS**, where limits protect the platform's costs and define what customers pay for.

## Decision

- **Plans live in code**, in a pure library `@acra/entitlements`, not in database rows.
  - Each plan maps to entitlements: `maxRepositories`, `maxMembers` (members plus pending invitations),
    `reviewsPerPeriod`, `aiSpendMicrosPerPeriod` and `fixProposals`.
  - Changing a plan's limits is a reviewed code change with tests, not an unaudited row edit.
  - Plan ids are stable strings (`free`, `team`, `business`) that billing (Phase 11) maps prices onto.
- **Enforcement is a deployment switch.** `PLANS_ENFORCED` (API and worker, default `false`).
  - Off: every organization gets the `unlimited` entitlements, and behaviour is exactly as before.
  - On: an organization's subscription row decides. No row means `free`.
- **One subscription row per organization** (`organization_subscriptions`): plan, status, current period, and who
  assigned it (an operator now, billing later). Periods are calendar months in UTC until billing supplies its own.
- **Usage is measured, not counted separately.**
  - Reviews that ran: review sessions in the period, excluding skipped ones.
  - AI spend: the sum of `model_executions.cost_micros`.
  - Active repositories, and members plus pending invitations.

  The numbers shown to the organization come from the same queries that enforcement uses, so the two cannot
  disagree. Existing indexes cover the period queries.

- **Enforced at the point of work, server-side:**
  - The worker checks review quota and AI spend before any AI call. Over a limit, the review is skipped with
    the reason, audited and counted. Nothing is sent to a model.
  - Fix proposals require the entitlement, combined with the organization policy (ADR-036): the stricter wins.
  - Repository activation and member invitations are checked in the same transaction as the write, so those
    limits are exact.
- **Refusals** answer **402 Payment Required** with a message naming the limit (for example "Your plan allows 2
  active repositories"). A concurrent write that loses its serializable transaction answers 409 and can be
  retried. Repositories registered automatically over the limit are stored inactive instead of failing the
  provider webhook.
- **Soft edges are documented, not hidden.** Reviews already running when a quota is reached finish. Concurrent
  workers can overshoot a review or spend quota by at most the number of reviews running at once. AI spend is
  known only after a model call, so the cap stops new reviews but not the one that crosses it.

## Consequences

- Self-hosted installations are unaffected unless they opt in.
- A plan change takes effect immediately for new work. Nothing already stored is deleted when an organization
  is over a lower limit: it can keep what it has but cannot add more (for example, no new repositories
  activated).
- Phase 11 only has to set `plan`, `status` and the period on the subscription row from payment events.
- Operators need the CLI to assign plans until billing exists.
