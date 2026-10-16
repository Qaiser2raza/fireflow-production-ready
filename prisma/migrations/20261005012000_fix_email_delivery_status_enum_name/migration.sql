-- Task 05 Commit 2 correction: align email delivery enum name with Prisma schema.
-- The original migration 20261004010000_add_email_deliveries created the enum as
-- snake_case email_delivery_status, but Prisma expects PascalCase "EmailDeliveryStatus".
-- This forward migration renames the type without touching table data or column values.
DO $$
DECLARE
    has_lower boolean := EXISTS (SELECT 1 FROM pg_type WHERE typname = 'email_delivery_status');
    has_upper boolean := EXISTS (SELECT 1 FROM pg_type WHERE typname = 'EmailDeliveryStatus');
BEGIN
    IF has_lower AND has_upper THEN
        RAISE EXCEPTION 'Both email_delivery_status and "EmailDeliveryStatus" enum types exist in public schema. Cannot proceed.';
    ELSIF NOT has_lower AND NOT has_upper THEN
        RAISE EXCEPTION 'Neither email_delivery_status nor "EmailDeliveryStatus" enum type exists in public schema. Cannot proceed.';
    ELSIF has_lower THEN
        ALTER TYPE email_delivery_status RENAME TO "EmailDeliveryStatus";
    END IF;
END $$;
