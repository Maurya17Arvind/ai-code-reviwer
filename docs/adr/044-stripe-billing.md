# ADR-044: Subscription billing with Stripe hosted pages and fetch-then-apply webhooks

**Status:** Proposed (Phase 11) · 2026-12-02

## Context

Phase 10 introduced plans and an `organization_subscriptions` row that an operator sets. A SaaS needs customers
to pay for and change plans themselves. The platform should never handle card data, because that would bring it
into PCI DSS scope. And the subscription state must stay correct even though payment events arrive
asynchronously, can be retried, duplicated or delivered out of order, and come from the internet.

## Decision

- **Stripe, with hosted pages only.**
  - Customers pay in Stripe Checkout and manage payment methods, invoices, plan changes and cancellation in the
    Stripe customer portal.
  - The platform creates sessions and receives webhooks. It never sees card numbers.
- **A small typed fetch client, not the Stripe SDK.**
  - The platform needs only customers, Checkout Sessions, portal sessions and subscription retrieval. As with
    GitLab and GitHub (ADR-027, ADR-029), a client of a few hundred lines keeps dependencies, timeouts and error
    mapping under our control.
  - The API version is pinned (`2025-03-31.basil`); the base URL is fixed in production and overridable only for
    the fake server in tests.
- **Prices are configuration.**
  - Stripe price ids (`STRIPE_PRICE_TEAM_MONTHLY`, `…_ANNUAL`, `STRIPE_PRICE_BUSINESS_…`) map to plan ids. Amounts
    and currency live in Stripe.
  - A subscription whose price is unknown to the configuration is treated as the default plan, never as a higher
    one.
- **Webhooks are signals; Stripe's API is the truth.**
  - `POST /api/webhooks/stripe` verifies `Stripe-Signature` (HMAC-SHA256 of `timestamp.raw-body` with the endpoint
    secret, 5-minute tolerance, constant-time comparison) and stores the event id, so duplicates are ignored.
  - For subscription and checkout events, the handler retrieves the subscription from Stripe and applies that
    state. Ordering and payload versions therefore cannot leave the row stale or regress it.
  - The organization comes from the subscription's metadata, set by the platform at checkout, and is
    cross-checked against the stored customer id. A webhook can never choose another tenant.
- **Mapping.**
  - Stripe `active` → ACTIVE, `trialing` → TRIALING, `past_due` and `unpaid` → PAST_DUE, `canceled` and
    `incomplete_expired` → CANCELED. `incomplete` keeps the previous state.
  - The billing period comes from the subscription items (`current_period_start` / `_end`).
  - `cancel_at_period_end` is shown to the customer; the plan stays until Stripe ends the subscription.
- **Grace and trials.**
  - PAST_DUE keeps the paid plan for `BILLING_GRACE_DAYS` (default 7), counted from `past_due_since`, then the
    Free limits apply until payment succeeds.
  - One 14-day Team trial per organization (`trial_used_at`), without a card. Checkout uses
    `payment_method_collection=if_required`, and Stripe cancels the trial if no payment method was added by the end.
- **Authorization.** Only OWNERs start checkout or open the portal. Return URLs are built from
  `DASHBOARD_PUBLIC_URL`, never from the request.
- **Off until configured.** Without `STRIPE_SECRET_KEY`, billing endpoints answer 404 and operators assign plans
  as in Phase 10. Billing requires `PLANS_ENFORCED=true`; the API refuses to start otherwise.

## Consequences

- One fewer dependency than the SDK; the client must follow Stripe API changes deliberately, at the pinned version.
- Every relevant webhook costs one Stripe API call, which is cheap and keeps the state correct.
- Operators can still use `plans-assign` (`source: operator`). A later billing event overwrites an
  operator-assigned plan for organizations that have a Stripe subscription.
- Tax, invoices and payment methods are Stripe's responsibility, configured in the Stripe dashboard.
