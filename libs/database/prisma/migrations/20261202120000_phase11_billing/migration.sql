-- Phase 11 step 2: billing records (ADR-044).

-- AlterTable
ALTER TABLE "organization_subscriptions" ADD COLUMN     "cancel_at_period_end" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "grace_ends_at" TIMESTAMPTZ(3),
ADD COLUMN     "past_due_since" TIMESTAMPTZ(3),
ADD COLUMN     "stripe_price_id" VARCHAR(255),
ADD COLUMN     "stripe_subscription_id" VARCHAR(255);

-- CreateTable
CREATE TABLE "billing_accounts" (
    "organization_id" UUID NOT NULL,
    "stripe_customer_id" VARCHAR(255) NOT NULL,
    "livemode" BOOLEAN NOT NULL,
    "trial_used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_accounts_pkey" PRIMARY KEY ("organization_id")
);

-- CreateTable
CREATE TABLE "stripe_events" (
    "id" VARCHAR(255) NOT NULL,
    "type" VARCHAR(100) NOT NULL,
    "livemode" BOOLEAN NOT NULL,
    "organization_id" UUID,
    "outcome" VARCHAR(20) NOT NULL,
    "processed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stripe_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "billing_accounts_stripe_customer_id_key" ON "billing_accounts"("stripe_customer_id");

-- CreateIndex
CREATE INDEX "stripe_events_processed_at_idx" ON "stripe_events"("processed_at");

-- CreateIndex
CREATE UNIQUE INDEX "organization_subscriptions_stripe_subscription_id_key" ON "organization_subscriptions"("stripe_subscription_id");

-- AddForeignKey
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stripe_events" ADD CONSTRAINT "stripe_events_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Data integrity (not expressible in the Prisma schema).

-- Before Phase 11 nothing synced from Stripe, so a "billing" row without a Stripe subscription was set by hand.
UPDATE "organization_subscriptions" SET "source" = 'operator'
  WHERE "source" = 'billing' AND "stripe_subscription_id" IS NULL;
-- A row is driven by Stripe exactly when it names the Stripe subscription; operator rows never do.
ALTER TABLE "organization_subscriptions" ADD CONSTRAINT "organization_subscriptions_billing_chk"
  CHECK (("source" = 'billing') = ("stripe_subscription_id" IS NOT NULL));
-- Grace is complete or absent, and never ends before it starts.
ALTER TABLE "organization_subscriptions" ADD CONSTRAINT "organization_subscriptions_grace_chk"
  CHECK (
    ("past_due_since" IS NULL AND "grace_ends_at" IS NULL)
    OR ("past_due_since" IS NOT NULL AND "grace_ends_at" IS NOT NULL AND "grace_ends_at" >= "past_due_since")
  );
-- Stripe identifiers keep their documented prefixes (defence against a mix-up of ids).
ALTER TABLE "organization_subscriptions" ADD CONSTRAINT "organization_subscriptions_stripe_ids_chk"
  CHECK (
    ("stripe_subscription_id" IS NULL OR "stripe_subscription_id" LIKE 'sub\_%')
    AND ("stripe_price_id" IS NULL OR "stripe_price_id" LIKE 'price\_%')
  );
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_customer_chk"
  CHECK ("stripe_customer_id" LIKE 'cus\_%');
ALTER TABLE "stripe_events" ADD CONSTRAINT "stripe_events_id_chk" CHECK ("id" LIKE 'evt\_%');
ALTER TABLE "stripe_events" ADD CONSTRAINT "stripe_events_outcome_chk"
  CHECK ("outcome" IN ('applied', 'unchanged', 'ignored'));
