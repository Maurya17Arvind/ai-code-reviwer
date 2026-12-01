# ADR-041: Self-service sign-up with a verified address and no account enumeration

**Status:** Accepted (Phase 9) · implemented; integration tests written but not yet run · 2026-11-26

## Context

Until Phase 9, every account was created by an operator (`users-create`) or by an organization admin
inviting someone (ADR-035). A SaaS needs people to create their own accounts (PROJECT_PLAN §14). Sign-up forms
are a classic source of two problems:

- **Account enumeration:** "this e-mail is already registered" tells an attacker who uses the service.
- **Accounts for addresses the person does not own:** someone signs up with another person's address, then
  later that person cannot register, or receives an account they never asked for.

Transactional mail (ADR-040) and e-mail verification (Phase 9 step 4) now exist, so both can be avoided.

## Decision

- **Off by default.**
  - `SIGNUP_ENABLED` (API, default `false`). Self-hosted installations keep invitation-only accounts.
  - Sign-up requires mail: the API refuses to start with `SIGNUP_ENABLED=true` and `MAIL_ENABLED=false`.
  - `GET /v1/auth/features` reports `signup`, so the dashboard shows the link only when it works.
- **One answer for every address.** `POST /v1/auth/signup { email, displayName }` always answers **202 with no
  body**. What happens next arrives only by e-mail:
  - **New address:** a user is created **without a password**, and a verification mail (`signup_verification`)
    carries a single-use link to choose one. Choosing it verifies the address (step 4).
  - **Existing account with a password:** an "you already have an account" mail (`account_exists`) with links to
    sign in and to reset the password. No link in it grants access.
  - **Existing account without a password** (an unfinished sign-up, or someone invited who never set a
    password): a fresh verification link. The inbox owner can finish setting up the account they were given.
    The display name of an existing account is never changed by a sign-up.
- **No password at sign-up.** The password is chosen only after the address is proven, through the existing
  setup-password page. So an account cannot be used before its address is verified, and a sign-up with
  someone else's address leaves only a passwordless row that nobody can sign in to.
- **Tokens and links** follow ADR-040: the API enqueues ids only and the worker mints a `SIGNUP` link (new
  `setup_token_purpose` value) valid for **24 hours**, marked as delivered by e-mail.
- **Abuse limits** (Redis, cluster-wide, as ADR-037):
  - Per client IP: 10 sign-ups per hour, answered with 429. This reveals nothing about accounts.
  - Per address: 3 per hour, keyed by a hash of the address, dropped **silently** with the same 202. A 429
    here would single out an address that was just used.
- **Audit:** `auth.signup_requested` with the platform as actor and the account as target, recording whether the
  account was new.

## Consequences

- Anyone can create passwordless user rows by signing up with arbitrary addresses, bounded by the rate limits.
  They cannot sign in, belong to no organization, and hold no data. A cleanup of stale unverified rows is a
  follow-up for the data-lifecycle phase (Phase 14).
- Known and unknown addresses still differ slightly in timing: a new address costs one insert. Both paths
  enqueue exactly one mail. The difference is far smaller than mail delivery jitter and is not observable in
  the response.
- After choosing a password and signing in, a new user has no organization, and the dashboard's existing
  onboarding sends them to create one (they become its OWNER).
- CAPTCHA or proof-of-work is not added. Rate limits plus verification are enough until abuse is observed.
