/**
 * DEV ONLY — never deploy this script.
 *
 * Hard-deletes a restaurant and all of its tenant-scoped data. This is the
 * nuclear option; it bypasses every tenant-isolation guard and permanently
 * destroys rows. It is intended only for wiping a dev database that was polluted
 * with test data.
 *
 * Safety guards (fail fast, print reason, do NOT delete):
 *   1. NODE_ENV must NOT be 'production'.
 *   2. The target database must be on localhost or 127.0.0.1.
 *   3. The restaurant (or its database) must have ZERO orders, ZERO payments,
 *      and ZERO journal entries. Financial records are immutable facts and
 *      must never be deleted by this script.
 *
 * Usage:
 *   set RESTAURANT_ID=<uuid>
 *   node --import tsx scripts/dev-hard-delete-restaurant.ts
 */
import { PrismaClient } from '@prisma/client';
import * as dotenv from 'dotenv';

dotenv.config();

const DATABASE_URL = process.env.DATABASE_URL || '';
const NODE_ENV = process.env.NODE_ENV || 'development';
const RESTAURANT_ID = process.env.RESTAURANT_ID;

function die(msg: string): never {
  console.error(`[HARD-DELETE] REFUSED: ${msg}`);
  process.exit(1);
}

function assertAllowedDatabase(): void {
  if (NODE_ENV === 'production') {
    die('NODE_ENV is production — hard delete is never allowed in production.');
  }

  // Extract host from DATABASE_URL (postgres://user:pass@HOST:PORT/dbname)
  let host: string | null = null;
  try {
    const url = new URL(DATABASE_URL);
    host = url.hostname;
  } catch {
    die(`Could not parse DATABASE_URL to determine host.`);
  }

  if (host !== 'localhost' && host !== '127.0.0.1') {
    die(`Database host "${host}" is not localhost/127.0.0.1 — hard delete is only allowed against a local database.`);
  }

  const dbName = (() => {
    try {
      const url = new URL(DATABASE_URL);
      return url.pathname.replace(/^\//, '');
    } catch {
      return 'unknown';
    }
  })();

  console.log(`[HARD-DELETE] Target database: ${dbName} on ${host}`);
}

async function main(): Promise<void> {
  assertAllowedDatabase();

  if (!RESTAURANT_ID) {
    die('RESTAURANT_ID env var is required.');
  }

  // Validate it's a UUID-like string (basic check).
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(RESTAURANT_ID)) {
    die(`RESTAURANT_ID does not look like a valid UUID: ${RESTAURANT_ID}`);
  }

  const prisma = new PrismaClient();

  try {
    // --- Guard: refuse if financial records exist ---
    const [orderCount, paymentCount, journalCount] = await prisma.$transaction([
      prisma.orders.count({ where: { restaurant_id: RESTAURANT_ID } }),
      prisma.payments.count({ where: { restaurant_id: RESTAURANT_ID } }),
      prisma.journal_entries.count({ where: { restaurant_id: RESTAURANT_ID as any } }),
    ]);

    if (orderCount > 0 || paymentCount > 0 || journalCount > 0) {
      die(
        `Restaurant ${RESTAURANT_ID} has financial/audit data — orders: ${orderCount}, ` +
        `payments: ${paymentCount}, journal entries: ${journalCount}. ` +
        `Hard delete refused: financial records are immutable and must survive.`
      );
    }

    console.log(`[HARD-DELETE] Restaurant ${RESTAURANT_ID} is clear of financial records. Proceeding with deletion.`);

    // --- Delete in dependency-safe order ---
    // The FK constraints are RESTRICT on financial tables, so this cascade order
    // matters. Tables with no FK to restaurants are skipped.
    await prisma.$transaction(async (tx) => {
      // Order-related (must come before orders)
      await tx.order_items.deleteMany({ where: { orders: { restaurant_id: RESTAURANT_ID } } });
      await tx.dine_in_orders.deleteMany({ where: { orders: { restaurant_id: RESTAURANT_ID } } });
      await tx.takeaway_orders.deleteMany({ where: { orders: { restaurant_id: RESTAURANT_ID as any } } });
      await tx.delivery_orders.deleteMany({ where: { orders: { restaurant_id: RESTAURANT_ID } } });
      await tx.reservation_orders.deleteMany({ where: { orders: { restaurant_id: RESTAURANT_ID } } });
      await tx.order_intelligence.deleteMany({ where: { orders: { restaurant_id: RESTAURANT_ID } } });

      // Orders themselves
      await tx.orders.deleteMany({ where: { restaurant_id: RESTAURANT_ID } });

      // Tables (reset to avoid FK violations)
      await tx.tables.updateMany({ where: { restaurant_id: RESTAURANT_ID }, data: { active_order_id: null } });

      // Other tenant-scoped tables
      await tx.transactions.deleteMany({ where: { restaurant_id: RESTAURANT_ID } });
      await tx.staff.deleteMany({ where: { restaurant_id: RESTAURANT_ID } });
      await tx.sections.deleteMany({ where: { restaurant_id: RESTAURANT_ID } });
      await tx.tables.deleteMany({ where: { restaurant_id: RESTAURANT_ID } });
      await tx.stations.deleteMany({ where: { restaurant_id: RESTAURANT_ID } });
      await tx.menu_items.deleteMany({ where: { restaurant_id: RESTAURANT_ID } });
      await tx.menu_categories.deleteMany({ where: { restaurant_id: RESTAURANT_ID } });
      await tx.customers.deleteMany({ where: { restaurant_id: RESTAURANT_ID } });
      await tx.vendors.deleteMany({ where: { restaurant_id: RESTAURANT_ID } });

      // The restaurant row itself — last, after all FK children are gone.
      await tx.restaurants.delete({ where: { id: RESTAURANT_ID } });
    });

    console.log(`[HARD-DELETE] Restaurant ${RESTAURANT_ID} and all tenant-scoped data deleted.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('[HARD-DELETE] Unexpected error:', err);
  process.exit(1);
});
