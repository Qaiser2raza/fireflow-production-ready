-- Task 06B: Store SHA-256 hashes of verification tokens instead of raw tokens.
--
-- Strategy (backward compatible):
--   1. Add `token_hash` column (SHA-256 hex, nullable) for secure lookup.
--   2. Make `token` column nullable so newly issued tokens omit raw-token storage.
--   3. Verification looks up by `token_hash` first, then falls back to the
--      plaintext `token` column for tokens issued before this migration
--      (outstanding links remain valid).
--   4. A later migration/backfill step hashes all existing plaintext tokens
--      into `token_hash`, after which the `token` column can be dropped.
--   5. A transient `raw_token` column on `email_deliveries` carries the raw
--      token from creation to dispatch for email rendering; it is cleared
--      after successful send so raw tokens are not persisted long-term.

-- Allow NULLs in token so new tokens can omit raw-token storage
ALTER TABLE "email_verification_tokens" ALTER COLUMN "token" DROP NOT NULL;

-- Add hash column for secure token lookup (SHA-256 hex = 64 chars)
ALTER TABLE "email_verification_tokens" ADD COLUMN IF NOT EXISTS "token_hash" VARCHAR(64);

-- Unique index on token_hash (PostgreSQL allows multiple NULLs in unique indexes)
CREATE UNIQUE INDEX IF NOT EXISTS "email_verification_tokens_token_hash_key" ON "email_verification_tokens"("token_hash");

-- Index on token_hash for lookup performance
CREATE INDEX IF NOT EXISTS "email_verification_tokens_token_hash_idx" ON "email_verification_tokens"("token_hash");

-- Transient raw_token column on deliveries for email rendering during dispatch.
-- Cleared after successful send so raw tokens are not persisted long-term.
ALTER TABLE "email_deliveries" ADD COLUMN IF NOT EXISTS "raw_token" VARCHAR(255);
