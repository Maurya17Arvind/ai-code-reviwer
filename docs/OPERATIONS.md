# Operations runbook

> Added in Phase 8 (2026-11-24). How to watch, troubleshoot and recover the platform.

## 1. Key metrics (Prometheus)

| Metric                                                 | Source | Use                                                  |
| ------------------------------------------------------ | ------ | ---------------------------------------------------- |
| `acra_http_requests_total{method,route,status}`        | api    | traffic, error rate (5xx), 429 rate (rate limiting)  |
| `acra_http_request_duration_seconds{method,route}`     | api    | latency per route template                           |
| `acra_queue_jobs{queue,state}`                         | api    | backlog (`waiting`), stuck work (`active`), `failed` |
| `acra_reviews_total{outcome}`                          | worker | completed / partial / failed / skipped / superseded  |
| `acra_review_duration_seconds{outcome}`                | worker | review latency (minutes for local models)            |
| `acra_ai_executions_total{provider,status,error_kind}` | worker | provider failures, e.g. `quota_exceeded`, `timeout`  |
| `acra_approval_executions_total{status}`               | worker | approved writes executed or failed                   |
| `acra_maintenance_actions_total{action}`               | worker | recovered stuck reviews, expired approvals           |
| `acra_mail_messages_total{purpose,outcome}`            | worker | mail sent / skipped / retry / failed (Phase 9)       |
| `acra_plan_limit_hits_total{limit}`                    | worker | reviews stopped by the review quota or AI budget     |
| `acra_process_*`                                       | both   | memory and uptime                                    |

## 2. Recommended alerts

| Alert                   | Condition (example)                                                                             | First steps                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| API errors              | `rate(acra_http_requests_total{status=~"5.."}[5m]) / rate(acra_http_requests_total[5m]) > 0.02` | API logs by `requestId`; readiness probe                                         |
| Review backlog          | `acra_queue_jobs{queue="reviews",state="waiting"} > 20` for 15 min                              | Worker running? Scale workers; provider latency                                  |
| AI provider failing     | `increase(acra_ai_executions_total{status="failed"}[30m]) > 5`                                  | Check `error_kind`: quota, timeout, unavailable                                  |
| Credit exhausted        | `increase(acra_ai_executions_total{error_kind="quota_exceeded"}[1h]) > 0`                       | Add provider credit or disable it in the policy                                  |
| Stuck reviews recovered | `increase(acra_maintenance_actions_total{action="stuckReviewsFailed"}[1h]) > 0`                 | Worker crashes or OOM kills; check worker logs                                   |
| Readiness failing       | API or worker `/health/ready` ≠ 200 for 2 min                                                   | PostgreSQL / Redis reachability                                                  |
| Rate limiting spikes    | `rate(acra_http_requests_total{status="429"}[5m])` well above normal                            | Attack or misconfigured `TRUST_PROXY_HOPS`                                       |
| Mail failing            | `increase(acra_mail_messages_total{outcome="failed"}[30m]) > 0`                                 | Audit `mail.failed` reason; SMTP credentials, relay status                       |
| Mail retrying           | `increase(acra_mail_messages_total{outcome="retry"}[15m]) > 10`                                 | Relay reachable? TLS required but not offered?                                   |
| Mail queue backlog      | `acra_queue_jobs{queue="mail",state="waiting"} > 50` for 10 min                                 | Worker running? Relay throttling?                                                |
| Mail dropped            | `increase(acra_mail_messages_total{outcome="skipped"}[1h]) > 0` with reason `mail_disabled`     | `MAIL_ENABLED` on the API but no SMTP on the worker                              |
| Plan limits hit         | `increase(acra_plan_limit_hits_total[1h]) > 0`                                                  | Expected for Free plans; check `plans-show`; upgrade or wait for the next period |

## 3. Common situations

**Reviews do not appear on a merge/pull request**

1. API logs: was the webhook accepted? (`Queued merge request review` / webhook status in
   `webhook_deliveries`). A 401 means a wrong webhook secret or token; GitHub shows deliveries under the
   App's Advanced tab, GitLab under Settings → Webhooks.
2. Worker running and ready? `GET :3001/health/ready`.
3. Review status in the dashboard (Reviews): `skipped` shows the reason (policy paused, repository
   inactive, `review.enabled: false`); `failed` shows the error code.

**A provider fails (`quota_exceeded`, `timeout`, `unavailable`)**

The review is published with the remaining providers (`partial`). If none succeeded it is `failed`, and
previous findings are not marked resolved. Fix the provider (credit, model name, local resources) or turn
it off in the organization policy.

**Worker crashed during a review**

Maintenance marks reviews RUNNING longer than 2× `AI_REVIEW_TIMEOUT_MS` (at least 30 min) as FAILED
(`worker_interrupted`). BullMQ retries stalled jobs. Otherwise a new commit triggers a new review.

**A user is throttled or forgot their password**

There is no account lock (Phase 8). Sign-in attempts are limited per client IP and per (account, IP) for
15 minutes, so trying again later or from another network works.

With mail configured, users reset their own password from "Forgot your password?" on the sign-in page. The
link is valid for 2 hours, works once, and signs out every session of the account. Without mail, an operator
issues a link with `admin.js users-setup-link --email …`. Organization admins cannot reset existing accounts:
identities are platform-wide (SECURITY.md §2g).

**A mail did not arrive**

1. Audit log (platform level): `mail.sent` with a `messageId` means the relay accepted it. Search the relay's
   logs for that id, then the recipient's spam folder.
2. `mail.failed` gives the reason: `SMTP 550 during RCPT` is a mailbox the relay rejects (not retried);
   connection or `AUTH` errors mean configuration or relay trouble (retried for about 15 minutes).
3. `mail.skipped`: `user_not_found` or `invitation_not_pending` are expected (deleted user, revoked
   invitation). `mail_disabled` means the worker has no SMTP configuration.
4. Reset and sign-up requests over the per-address budget are dropped silently by design
   (`auth.password_reset_throttled`).

**An organization hit a plan limit** (Phase 10, ADR-043)

`admin.js plans-show --org <slug>` prints the plan, the period and usage against every limit, exactly as the
dashboard's "Plan and limits" page shows them. Reviews over the quota or budget are skipped with the reason in
the review list and a `plan.limit_reached` audit entry. Until billing exists (Phase 11), change the plan with
`admin.js plans-assign --org <slug> --plan team` (audited). Repositories that were registered inactive over the
limit must then be activated in the dashboard.

**Someone needs to join an organization**

An admin invites them from Members (ADR-042). They join only when they accept. Invitations expire after 72
hours; "Resend" sends a new link and voids the old one. An organization can send 50 invitations a day and each
account 100 across its organizations; operators can still add a member directly with `admin.js`.

**Rotate secrets**

- `GITHUB_WEBHOOK_SECRET`: change it in the GitHub App and the API environment together.
- GitLab tokens: reconnect the project in the dashboard (Repositories → Connect GitLab project). This also
  rotates the webhook token.
- `METRICS_TOKEN`: update the API, the worker and the Prometheus scrape configuration together.
- `CREDENTIALS_MASTER_KEY`: envelope encryption supports a key id (`kid:base64`). Re-encryption of stored
  tokens is a planned operator command; until then reconnect connections after a key change.

## 4. Data retention

- Audit logs are append-only (database trigger) and never deleted by the platform.
- Expired or revoked sessions and used or expired setup links are deleted 7 days after expiry.
- Invitations are kept with their outcome (accepted, declined, revoked or expired) for the audit trail.
- Accounts created by sign-up that never confirmed their address are kept for now (cleanup: Phase 14).
- Usage is measured from review sessions and model executions, so keeping them is also what makes quotas
  accurate.
- Review sessions, findings, executions and fixes are kept; delete per organization only with a
  deliberate, audited operator procedure (not provided yet).

## 5. Load test

`node tools/load-test/load-test.mjs --base <api url> --findings 20000` against a disposable database with
`RATE_LIMIT_ENABLED=false`. Baseline on the development laptop (2026-11-24, 20,000 findings, 20 concurrent
clients): list endpoints p95 under 100 ms; analytics p95 169 ms; usage p95 93 ms.
