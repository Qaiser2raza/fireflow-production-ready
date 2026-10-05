-- Task 07b — canonical device identity and pairing security

-- 1. DeviceStatus enum: PENDING (just paired) → ACTIVE (approved) → REVOKED
CREATE TYPE "DeviceStatus" AS ENUM ('PENDING', 'ACTIVE', 'REVOKED');

-- 2. Lifecycle columns on registered_devices
ALTER TABLE "registered_devices"
    ADD COLUMN IF NOT EXISTS "device_status" "DeviceStatus" NOT NULL DEFAULT 'PENDING',
    ADD COLUMN IF NOT EXISTS "device_external_id" TEXT,
    ADD COLUMN IF NOT EXISTS "approved_by" TEXT,
    ADD COLUMN IF NOT EXISTS "approved_at" TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS "revoked_at" TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS "revoked_by" TEXT;

-- 3. device_id FK on staff_devices links staff <-> device
ALTER TABLE "staff_devices"
    ADD COLUMN IF NOT EXISTS "device_id" TEXT;

CREATE INDEX IF NOT EXISTS "idx_staff_devices_device_id" ON "staff_devices"("device_id");

-- 4. pairing_code column is now nullable (code is verified via hashed_code and consumed)
ALTER TABLE "pairing_codes"
    ALTER COLUMN "pairing_code" DROP NOT NULL;
