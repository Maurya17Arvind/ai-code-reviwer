# ADR-042: Organization invitations that the invitee accepts

**Status:** Accepted (Phase 9) · implemented; integration tests written but not yet run · 2026-11-30

## Context

Until Phase 9, an organization admin "added a member" by e-mail address. The membership started immediately.
For a new address the admin got a setup link to pass on; for an existing account nothing was asked.

SECURITY.md §2g lists the consequence as a residual risk: **joining without consent**. Any admin of any
organization could put any existing account into their organization. The account would then see that
organization, appear in its member list, and be attributed in its audit log.

Plain self-service sign-up (ADR-041) makes this worse, because anyone can now become an admin of an
organization. And a SaaS that mails invitations on behalf of any admin is a spam relay unless it is limited.

## Decision

- **Invitations, not direct adds.** Admins create an `organization_invitations` row with an e-mail, a role and
  the inviter. Membership starts **only when the invitee accepts**. `POST /organizations/:id/members` is
  removed. Operators can still add members directly through the admin CLI, which is a platform action.
- **States.** An invitation is pending until it is accepted, declined, revoked or expired (72 hours). A CHECK
  constraint allows at most one of `accepted_at`, `declined_at` and `revoked_at`. Re-inviting an address
  revokes its earlier pending invitation, so each address has at most one live invitation per organization.
- **Single-use links (ADR-040).** Each invitation carries at most one live link token (hash only).
  - With mail, the worker mints it when it sends the invitation (`delivered_by_email`).
  - Without mail, the API mints it and shows the link once to the admin, as setup links did before.
  - Resending mints a new token and voids the old one.
- **Accepting.**
  - **A new address**, or an account that never set a password: the link opens a page where the invitee chooses
    a name and password (`POST /v1/invitations/accept-new`). This creates or finishes the account, sets the
    password, accepts the invitation and starts the membership in one transaction. A link that arrived by
    e-mail also verifies the address (Phase 9 step 4).
  - **An existing account with a password:** the link never sets a password. The invitee signs in, and pending
    invitations for the signed-in account's address are listed in the dashboard (`GET /v1/invitations`), to
    accept or decline. The address must match the session's account. A link opened by someone else proves
    nothing.
  - Looking up an invitation by its link (`POST /v1/invitations/lookup`; the token travels in the body, never in
    a URL) shows the organization, role and inviter, and whether to sign in or create an account. Only the
    token holder learns that.
- **Abuse limits** (Redis, as ADR-037), answered with 429:
  - 50 invitations per organization per 24 hours;
  - 100 per inviting account per 24 hours, across all its organizations. Anyone can create organizations, so a
    per-organization budget alone would not stop one account from mailing without limit.

  A self-service account cannot turn the platform into a bulk mailer.

- **Role rules stay as ADR-035:** only an OWNER can invite an OWNER. The role is fixed when the invitation is
  created.
- **Audit:** `invitation.created`, `invitation.revoked`, `invitation.resent` (organization level, by the admin),
  `invitation.accepted` and `invitation.declined` (organization level, by the invitee), and `member.added` on
  acceptance.

## Consequences

- Closes "joining without consent" (SECURITY.md §2g). Existing accounts can no longer be placed into an
  organization by its admins.
- Admins see pending invitations separately from members. A member list contains only people who agreed to
  be there.
- The existing setup-link endpoint for members stays, for members created before Phase 9 who never set a
  password. Its restrictions from ADR-035 still apply.
- Invited addresses are visible to the organization's admins: they typed them. Declined and revoked
  invitations remain in the audit log.
