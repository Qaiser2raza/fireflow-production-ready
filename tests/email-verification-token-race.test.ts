/**
 * Task 05 (commit 1) + Task 06B — concurrent verification-token race + hash storage.
 *
 * `createVerificationEmail` used to invalidate and then create as two independent
 * writes, so two concurrent resends could both invalidate, both create, and leave
 * two live tokens for one address — each of which then verifies successfully.
 * Invalidate-then-create is now one transaction behind a transaction-scoped
 * advisory lock keyed on the normalized address.
 *
 * Task 06B: newly issued tokens store only their SHA-256 hash (`token_hash`).
 * The raw `token` column is NULL for new rows. Verification looks up by hash
 * first, falling back to plaintext `token` for pre-migration tokens.
 *
 * Run: npm run test:safe -- tests/email-verification-token-race.test.ts
 */
import './_test-db-guard';
import 'dotenv/config';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { EmailVerificationService } from '../src/api/services/EmailVerificationService';
import { ACTIVE } from './helpers/tenantFixtures';

const prisma = new PrismaClient();

const CONCURRENCY = 10;

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, extra?: string) {
    if (cond) { passed++; console.log(`PASS: ${name}`); }
    else { failed++; console.log(`FAIL: ${name}${extra ? ' :: ' + extra : ''}`); }
}

interface Fixture { restaurantId: string; staffId: string; email: string; }

const trash: string[] = [];

async function makeFixture(): Promise<Fixture> {
    const email = `verify-race-${crypto.randomBytes(6).toString('hex')}@test.fireflow`;
    const restaurant = await prisma.restaurants.create({
        data: {
            name: `VerifyRace ${Date.now()}`,
            slug: `verify-race-${crypto.randomBytes(6).toString('hex')}`,
            subscription_status: ACTIVE,
        },
    });
    const staff = await prisma.staff.create({
        data: {
            restaurant_id: restaurant.id,
            name: 'Verify Race Owner',
            role: 'OWNER',
            email,
            pin: '',
            hashed_pin: await bcrypt.hash('123456', 10),
            status: 'active',
        },
    });
    trash.push(restaurant.id);
    return { restaurantId: restaurant.id, staffId: staff.id, email };
}

async function unusedTokenCount(email: string): Promise<number> {
    const result = await prisma.email_verification_tokens.aggregate({
        where: { email, used: false },
        _count: { id: true },
    });
    return result._count.id;
}

async function cleanup(): Promise<void> {
    for (const restaurantId of trash) {
        await prisma.email_deliveries.deleteMany({
            where: { restaurant_id: restaurantId },
        }).catch(() => {});
        const staff = await prisma.staff.findMany({ where: { restaurant_id: restaurantId }, select: { id: true } });
        await prisma.email_verification_tokens.deleteMany({
            where: { restaurant_id: restaurantId },
        }).catch(() => {});
        for (const s of staff) {
            await prisma.email_verification_tokens.deleteMany({ where: { staff_id: s.id } }).catch(() => {});
        }
        await prisma.staff.deleteMany({ where: { restaurant_id: restaurantId } }).catch(() => {});
        await prisma.restaurants.deleteMany({ where: { id: restaurantId } }).catch(() => {});
    }
}

async function runTests(): Promise<void> {
    console.log('\n--- a single mint invalidates the previous token ---');
    {
        const f = await makeFixture();
        const first = (await EmailVerificationService.createVerificationEmail(f.email, f.staffId, f.restaurantId)).token;
        const second = (await EmailVerificationService.createVerificationEmail(f.email, f.staffId, f.restaurantId)).token;

        const firstRow = await prisma.email_verification_tokens.findUnique({
            where: { token_hash: EmailVerificationService.hashToken(first) },
        });
        const secondRow = await prisma.email_verification_tokens.findUnique({
            where: { token_hash: EmailVerificationService.hashToken(second) },
        });

        assert('the first token is invalidated by the second mint', firstRow?.used === true, String(firstRow?.used));
        assert('the second token is the only live one', secondRow?.used === false && (await unusedTokenCount(f.email)) === 1);
        assert('the two mints returned different tokens', first !== second);
        await cleanup();
    }

    console.log('\n--- 10 concurrent resends leave exactly ONE live token ---');
    {
        const f = await makeFixture();

        // A token that exists BEFORE the burst: it must be invalidated by it.
        const preExisting = (await EmailVerificationService.createVerificationEmail(f.email, f.staffId, f.restaurantId)).token;

        const issued = await Promise.all(
            Array.from({ length: CONCURRENCY }, () =>
                EmailVerificationService.createVerificationEmail(f.email, f.staffId, f.restaurantId)
            )
        );

        const liveCount = await unusedTokenCount(f.email);
        const all = await prisma.email_verification_tokens.findMany({
            where: { email: f.email },
            select: { token_hash: true, used: true },
        });

        assert(`all ${CONCURRENCY} concurrent mints returned a distinct token`,
            new Set(issued.map(r => r.token)).size === CONCURRENCY, String(new Set(issued.map(r => r.token)).size));
        assert(`exactly one live token survives ${CONCURRENCY} concurrent resends`,
            liveCount === 1, `liveCount=${liveCount}`);
        assert('every row for the address is accounted for',
            all.length === CONCURRENCY + 1, `rows=${all.length}`);

        const liveHash = all.find((r) => !r.used)?.token_hash;
        const supersededUsed = all.filter((r) => r.token_hash !== liveHash).every((r) => r.used === true);
        assert('every other token is invalidated', supersededUsed);

        const preExistingRow = await prisma.email_verification_tokens.findUnique({
            where: { token_hash: EmailVerificationService.hashToken(preExisting) },
        });
        assert('the token that existed before the burst is invalidated',
            preExistingRow?.used === true, String(preExistingRow?.used));

        console.log('\n--- the surviving token verifies exactly once ---');
        // The survivor is one of the tokens the burst issued (we know it from
        // the unused count being exactly 1).
        const survivorToken = issued.find((r) =>
            !all.find((a) => a.token_hash === EmailVerificationService.hashToken(r.token))?.used
        )?.token;

        assert('the survivor is one of the tokens the burst issued', !!survivorToken);

        if (survivorToken) {
            const verified = await EmailVerificationService.verifyToken(survivorToken);
            assert('the surviving token verifies', verified.valid === true, verified.error);
            assert('verification reports the right address', verified.email === f.email, String(verified.email));
            assert('verification reports the right staff row', verified.staffId === f.staffId, String(verified.staffId));
            assert('verification reports the right tenant', verified.restaurantId === f.restaurantId, String(verified.restaurantId));

            const replay = await EmailVerificationService.verifyToken(survivorToken);
            assert('the surviving token cannot be replayed', replay.valid === false, replay.error);

            for (const dead of issued.filter((t) => t !== survivorToken)) {
                const attempt = await EmailVerificationService.verifyToken(dead);
                assert('a superseded token never verifies', attempt.valid === false, attempt.error);
            }
        }

        assert('no live token is left after verification', (await unusedTokenCount(f.email)) === 0);
        await cleanup();
    }

    console.log('\n--- concurrent replays of the same token leave exactly one success ---');
    {
        const f = await makeFixture();
        const { token } = await EmailVerificationService.createVerificationEmail(f.email, f.staffId, f.restaurantId);

        const CONCURRENCY = 8;
        const results = await Promise.all(
            Array.from({ length: CONCURRENCY }, () => EmailVerificationService.verifyToken(token))
        );

        const successes = results.filter((r) => r.valid === true);
        const failures = results.filter((r) => r.valid === false);

        assert('exactly one concurrent replay succeeds', successes.length === 1, String(successes.length));
        assert('every other concurrent replay fails', failures.length === CONCURRENCY - 1, String(failures.length));
        assert('all failures report already_used', failures.every((r) => r.error === 'Verification token has already been used'));

        const row = await prisma.email_verification_tokens.findUnique({
            where: { token_hash: EmailVerificationService.hashToken(token) },
        });
        assert('the token row is marked used', row?.used === true);

        const successAudits = await prisma.audit_logs.count({
            where: { entity_id: row!.id, action_type: 'EMAIL_VERIFICATION_SUCCEEDED' },
        });
        assert('exactly one success audit row is written', successAudits === 1, String(successAudits));

        const failAudits = await prisma.audit_logs.count({
            where: { entity_id: row!.id, action_type: 'EMAIL_VERIFICATION_FAILED' },
        });
        assert('every concurrent failure is audited', failAudits === CONCURRENCY - 1, String(failAudits));

        assert('no live token remains after the race', (await unusedTokenCount(f.email)) === 0);
        await cleanup();
    }

    console.log('\n--- newly issued tokens are stored as hashes only ---');
    {
        const f = await makeFixture();
        const { token, tokenId } = await EmailVerificationService.createVerificationEmail(
            f.email,
            f.staffId,
            f.restaurantId
        );

        // Raw token must NOT be persisted in the token table.
        const row = await prisma.email_verification_tokens.findUnique({
            where: { id: tokenId },
            select: { token: true, token_hash: true, used: true },
        });
        assert('token column is NULL for newly issued tokens', row?.token === null);
        assert('token_hash is SHA-256 (64 hex chars)', !!row?.token_hash && /^[0-9a-f]{64}$/.test(row.token_hash));
        assert('token_hash matches SHA-256 of raw token',
            row.token_hash === EmailVerificationService.hashToken(token));

        // Raw token must NOT appear in audit records.
        const audits = await prisma.audit_logs.findMany({
            where: { entity_id: tokenId },
            select: { details: true },
        });
        const auditBlob = JSON.stringify(audits);
        assert('no raw token in audit records', !auditBlob.includes(token));
        assert('no raw email in audit records', !auditBlob.includes(f.email));

        // The raw token still verifies through hash lookup.
        const verified = await EmailVerificationService.verifyToken(token);
        assert('raw token verifies via hash lookup', verified.valid === true);
        assert('verification reports correct address', verified.email === f.email);

        // After verification, token is used.
        const usedRow = await prisma.email_verification_tokens.findUnique({
            where: { id: tokenId },
            select: { used: true },
        });
        assert('token is marked used after verification', usedRow?.used === true);

        await cleanup();
    }

    console.log('\n--- a caller-supplied transaction joins the same lock ---');
    {
        const f = await makeFixture();
        const outside = (await EmailVerificationService.createVerificationEmail(f.email, f.staffId, f.restaurantId)).token;

        const inside = await prisma.$transaction(async (tx) => {
            const result = await EmailVerificationService.createVerificationEmail(f.email, f.staffId, f.restaurantId, tx);
            // Inside the same transaction the caller sees its own write, which
            // proves the token was created on the injected client, not a separate
            // connection that could have committed independently.
            const visible = await tx.email_verification_tokens.findUnique({
              where: { token_hash: EmailVerificationService.hashToken(result.token) },
            });
            assert('the token was created on the injected transaction client', visible?.used === false);
            return result.token;
        });

        const outsideRow = await prisma.email_verification_tokens.findUnique({
          where: { token_hash: EmailVerificationService.hashToken(outside) },
        });
        assert('the pre-existing token was invalidated inside the caller transaction',
            outsideRow?.used === true, String(outsideRow?.used));

        const liveCount = await unusedTokenCount(f.email);
        assert('exactly one live token after the caller transaction', liveCount === 1, `liveCount=${liveCount}`);

        // Verify the inside token is the one that survived (not used).
        const insideRow = await prisma.email_verification_tokens.findUnique({
            where: { token_hash: EmailVerificationService.hashToken(inside) },
        });
        assert('the caller transaction token is the survivor', insideRow?.used === false);

        await cleanup();
    }

    console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
}

runTests()
    .catch((err) => {
        console.error('FATAL', err);
        failed++;
    })
    .finally(async () => {
        await cleanup();
        await prisma.$disconnect();
        process.exit(failed === 0 ? 0 : 1);
    });
