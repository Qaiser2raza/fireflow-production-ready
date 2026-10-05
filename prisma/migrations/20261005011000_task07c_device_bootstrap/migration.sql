-- Task 07c — device enrollment: bootstrap token + nullable auth_token_hash

-- 1. Make auth_token_hash nullable — set only at claim time, not at verify time
ALTER TABLE "registered_devices"
    ALTER COLUMN "auth_token_hash" DROP NOT NULL;

-- 2. Bootstrap token columns: one-time credential for enrollee to claim the
--    permanent device credential after manager approval. Hash only.
ALTER TABLE "registered_devices"
    ADD COLUMN IF NOT EXISTS "bootstrap_token_hash" TEXT,
    ADD COLUMN IF NOT EXISTS "bootstrap_expires_at" TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS "idx_registered_devices_bootstrap_token_hash" ON "registered_devices"("bootstrap_token_hash");
