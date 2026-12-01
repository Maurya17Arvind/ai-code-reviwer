-- Phase 10 step 2: organization subscriptions (ADR-043).

-- CreateEnum
CREATE TYPE "subscription_status" AS ENUM ('ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELED');

-- CreateTable
CREATE TABLE "organization_subscriptions" (
    "organization_id" UUID NOT NULL,
    "plan" VARCHAR(40) NOT NULL,
    "status" "subscription_status" NOT NULL DEFAULT 'ACTIVE',
    "current_period_start" TIMESTAMPTZ(3),
    "current_period_end" TIMESTAMPTZ(3),
    "source" VARCHAR(20) NOT NULL,
    "assigned_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "organization_subscriptions_pkey" PRIMARY KEY ("organization_id")
);

-- AddForeignKey
ALTER TABLE "organization_subscriptions" ADD CONSTRAINT "organization_subscriptions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_subscriptions" ADD CONSTRAINT "organization_subscriptions_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Data integrity (not expressible in the Prisma schema).

-- Plan ids are defined in code (@acra/entitlements); a new plan needs a migration on purpose.
ALTER TABLE "organization_subscriptions" ADD CONSTRAINT "organization_subscriptions_plan_chk"
  CHECK ("plan" IN ('free', 'team', 'business'));
ALTER TABLE "organization_subscriptions" ADD CONSTRAINT "organization_subscriptions_source_chk"
  CHECK ("source" IN ('operator', 'billing'));
-- A billing period is complete or absent (absent = calendar months), and never empty.
ALTER TABLE "organization_subscriptions" ADD CONSTRAINT "organization_subscriptions_period_chk"
  CHECK (
    ("current_period_start" IS NULL AND "current_period_end" IS NULL)
    OR ("current_period_start" IS NOT NULL AND "current_period_end" IS NOT NULL
        AND "current_period_start" < "current_period_end")
  );
