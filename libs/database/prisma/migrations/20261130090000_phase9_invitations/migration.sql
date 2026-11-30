-- Phase 9 step 6: organization invitations that the invitee accepts (ADR-042).

-- CreateTable
CREATE TABLE "organization_invitations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "role" "organization_role" NOT NULL,
    "invited_by_id" UUID NOT NULL,
    "token_hash" CHAR(64),
    "delivered_by_email" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "accepted_at" TIMESTAMPTZ(3),
    "accepted_by_id" UUID,
    "declined_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "organization_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organization_invitations_token_hash_key" ON "organization_invitations"("token_hash");

-- CreateIndex
CREATE INDEX "organization_invitations_organization_id_created_at_idx" ON "organization_invitations"("organization_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "organization_invitations_email_idx" ON "organization_invitations"("email");

-- AddForeignKey
ALTER TABLE "organization_invitations" ADD CONSTRAINT "organization_invitations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_invitations" ADD CONSTRAINT "organization_invitations_invited_by_id_fkey" FOREIGN KEY ("invited_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_invitations" ADD CONSTRAINT "organization_invitations_accepted_by_id_fkey" FOREIGN KEY ("accepted_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Data integrity (not expressible in the Prisma schema).

-- Addresses are stored normalised, like users.email.
ALTER TABLE "organization_invitations" ADD CONSTRAINT "organization_invitations_email_lowercase_chk"
  CHECK ("email" = lower("email"));
-- An invitation ends at most once: accepted, declined or revoked.
ALTER TABLE "organization_invitations" ADD CONSTRAINT "organization_invitations_single_outcome_chk"
  CHECK (num_nonnulls("accepted_at", "declined_at", "revoked_at") <= 1);
-- Accepted exactly when an accepting user is recorded.
ALTER TABLE "organization_invitations" ADD CONSTRAINT "organization_invitations_accepted_by_chk"
  CHECK (("accepted_at" IS NULL) = ("accepted_by_id" IS NULL));
