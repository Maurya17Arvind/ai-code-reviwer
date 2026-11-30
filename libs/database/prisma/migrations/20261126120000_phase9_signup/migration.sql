-- Phase 9 step 5: self-service sign-up (ADR-041).

-- AlterEnum
ALTER TYPE "setup_token_purpose" ADD VALUE 'SIGNUP';
