-- Task 05 Commit 2: email delivery substrate
-- Adds email_deliveries table and email_delivery_status enum.
-- No schema changes to email_verification_tokens — the FK is nullable so
-- existing flows are unaffected until Commit 3 activates delivery.

-- Create the enum type (idempotent: only if it doesn't exist)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'email_delivery_status') THEN
        CREATE TYPE email_delivery_status AS ENUM ('PENDING', 'PROCESSING', 'SENT', 'DEAD_LETTER', 'SKIPPED');
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS email_deliveries (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    restaurant_id            UUID NULL,
    email_verification_token_id UUID NULL,
    template                 VARCHAR(100) NOT NULL,
    status                   email_delivery_status NOT NULL DEFAULT 'PENDING',
    attempt_count            INTEGER NOT NULL DEFAULT 0,
    available_at             TIMESTAMP(6) NOT NULL DEFAULT NOW(),
    provider_message_id      VARCHAR(255) NULL,
    last_error               TEXT NULL,
    lock_owner               VARCHAR(255) NULL,
    lock_expires_at          TIMESTAMP(6) NULL,
    processed_at             TIMESTAMP(6) NULL,
    created_at               TIMESTAMP(6) NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMP(6) NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_deliveries_status_available
    ON email_deliveries (status, available_at);
CREATE INDEX IF NOT EXISTS idx_email_deliveries_restaurant
    ON email_deliveries (restaurant_id);
CREATE INDEX IF NOT EXISTS idx_email_deliveries_token_id
    ON email_deliveries (email_verification_token_id);

-- FK to email_verification_tokens — ON DELETE SET NULL so a deleted token
-- leaves the delivery row intact for audit.
ALTER TABLE email_deliveries
    ADD CONSTRAINT fk_email_deliveries_verification_token
    FOREIGN KEY (email_verification_token_id)
    REFERENCES email_verification_tokens (id)
    ON DELETE SET NULL;

-- Auto-update the updated_at timestamp
CREATE OR REPLACE FUNCTION trigger_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS set_updated_at_email_deliveries ON email_deliveries;
CREATE TRIGGER set_updated_at_email_deliveries
    BEFORE UPDATE ON email_deliveries
    FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();
