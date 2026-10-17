-- Task 06B.1: Remove persisted raw verification tokens from email_deliveries.
--
-- The previous migration (20261005013000_hash_email_verification_tokens) added a
-- transient `raw_token` column to `email_deliveries` for email dispatch. That
-- column is a security risk: raw verification tokens can survive failed
-- deliveries, retries, and process crashes. This migration removes it.
--
-- Raw tokens are now passed in-memory from token creation to the email adapter
-- and are never persisted in any table.
ALTER TABLE "email_deliveries" DROP COLUMN IF EXISTS "raw_token";
