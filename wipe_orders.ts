import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

// Baseline tenants that must NEVER be wiped unless explicitly targeted by name.
const BASELINE_TENANT_NAMES = ['fireflow-showcase'];
const BASELINE_TENANT_PREFIX = 'fireflow-test-';

function parseArgs(argv: string[]): { confirmWipe: boolean; targetId?: string; targetSlug?: string; allowAll: boolean } {
    let confirmWipe = false;
    let targetId: string | undefined;
    let targetSlug: string | undefined;
    let allowAll = false;

    for (let i = 2; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--confirm-wipe') {
            confirmWipe = true;
        } else if (arg === '--allow-all') {
            allowAll = true;
        } else if (arg.startsWith('--restaurantId=')) {
            targetId = arg.split('=', 2)[1];
        } else if (arg.startsWith('--slug=')) {
            targetSlug = arg.split('=', 2)[1];
        }
    }

    return { confirmWipe, targetId, targetSlug, allowAll };
}

function isBaselineProtected(name: string, slug: string): boolean {
    if (BASELINE_TENANT_NAMES.includes(slug) || BASELINE_TENANT_NAMES.includes(name)) return true;
    if (slug.startsWith(BASELINE_TENANT_PREFIX) || name.startsWith(BASELINE_TENANT_PREFIX)) return true;
    return false;
}

async function wipeTransactionalData() {
    const { confirmWipe, targetId, targetSlug, allowAll } = parseArgs(process.argv);

    // 1. Explicit confirmation flag required.
    if (!confirmWipe) {
        console.error("ERROR: --confirm-wipe flag is required to execute wipe_orders.ts.");
        console.error("Usage: npx tsx wipe_orders.ts --confirm-wipe [--restaurantId=<id> | --slug=<slug>] [--allow-all]");
        process.exit(1);
    }

    // 2. Explicit target required (refuse mass wipes by default).
    if (!targetId && !targetSlug && !allowAll) {
        console.error("ERROR: A target is required. Specify --restaurantId=<id> or --slug=<slug>.");
        console.error("Use --allow-all only if you intend to wipe every non-protected tenant.");
        process.exit(1);
    }

    // 3. Environment guards: refuse production / cloud unless ALLOW_DESTRUCTIVE_WIPE=true.
    const nodeEnv = process.env.NODE_ENV || '';
    const deployMode = process.env.FIREFLOW_DEPLOYMENT_MODE || '';
    const allowDestructive = process.env.ALLOW_DESTRUCTIVE_WIPE === 'true';

    if ((nodeEnv === 'production' || deployMode === 'cloud') && !allowDestructive) {
        console.error("ERROR: wipe_orders.ts is disabled in production/cloud environments.");
        console.error("Set ALLOW_DESTRUCTIVE_WIPE=true to override (not recommended).");
        process.exit(1);
    }

    console.log(`Starting transactional data wipe (NODE_ENV=${nodeEnv}, FIREFLOW_DEPLOYMENT_MODE=${deployMode})...`);

    try {
        // Build the where clause based on target.
        let where: any = {};
        if (targetId) {
            where.id = targetId;
        } else if (targetSlug) {
            where.slug = targetSlug;
        }
        // If allowAll, where stays {} (matches all).

        // 4. Resolve target restaurants and enforce baseline protection.
        const targets = await prisma.restaurants.findMany({ where, select: { id: true, name: true, slug: true } });

        if (targets.length === 0) {
            console.log("No matching restaurants found. Nothing to wipe.");
            return;
        }

        for (const t of targets) {
            const protectedByDefault = isBaselineProtected(t.name, t.slug);

            // Baseline tenants are protected unless explicitly targeted by name.
            if (protectedByDefault && !targetId && !targetSlug) {
                console.log(`SKIP (baseline protected): ${t.slug} (${t.name})`);
                continue;
            }

            // Even with explicit targeting, show a clear warning for baseline tenants.
            if (protectedByDefault) {
                console.log(`WARNING: Wiping baseline-protected tenant: ${t.slug} (${t.name})`);
            }

            console.log(`Wiping tenant: ${t.slug} (${t.name})`);

            // Delete in reverse order of dependencies.
            await prisma.transactions.deleteMany({ where: { restaurant_id: t.id } });
            await prisma.order_items.deleteMany({ where: { order: { restaurant_id: t.id } } });
            await prisma.dine_in_orders.deleteMany({ where: { order: { restaurant_id: t.id } } });
            await prisma.takeaway_orders.deleteMany({ where: { order: { restaurant_id: t.id } } });
            await prisma.delivery_orders.deleteMany({ where: { order: { restaurant_id: t.id } } });
            await prisma.reservation_orders.deleteMany({ where: { order: { restaurant_id: t.id } } });
            await prisma.order_intelligence.deleteMany({ where: { order: { restaurant_id: t.id } } });
            await prisma.fire_batches.deleteMany({ where: { order: { restaurant_id: t.id } } });
            await prisma.orders.deleteMany({ where: { restaurant_id: t.id } });

            await prisma.cashier_shift_logs.deleteMany({ where: { restaurant_id: t.id } });
            await prisma.cashier_sessions.deleteMany({ where: { restaurant_id: t.id } });

            await prisma.ledger_entries.deleteMany({ where: { restaurant_id: t.id } });

            await prisma.rider_settlements.deleteMany({ where: { restaurant_id: t.id } });
            await prisma.rider_shifts.deleteMany({ where: { restaurant_id: t.id } });
        }

        console.log("✅ Wipe complete.");
    } catch (err) {
        console.error("Error wiping data:", err);
        process.exit(1);
    } finally {
        await prisma.$disconnect();
    }
}

wipeTransactionalData();
