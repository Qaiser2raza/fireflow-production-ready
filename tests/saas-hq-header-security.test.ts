// Mission 011 Step 2 — x-target-restaurant header security test
// Verifies cross-tenant protection: only SUPER_ADMIN can override restaurant
// context via x-target-restaurant header. Non-admins are ignored.

import './_test-db-guard';
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcrypt';
import { authMiddleware } from '../src/api/middleware/authMiddleware';
import { jwtService } from '../src/api/services/auth/JwtService';

const prisma = new PrismaClient();

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`PASS: ${name}`); }
  else { failed++; console.log(`FAIL: ${name}${detail ? ` :: ${detail}` : ''}`); }
}

function createMockReq(headers: Record<string, string>): any {
  return {
    headers,
    originalUrl: '/api/terminals/pairing-token',
    method: 'POST',
    query: {},
    body: {},
    restaurantId: undefined,
    staffId: undefined,
    role: undefined,
    staff: undefined,
    supportSession: undefined,
  } as any;
}

function createMockRes(): any {
  let statusCode = 200;
  let jsonBody: any = null;
  return {
    status: (code: number) => { statusCode = code; return { json: (body: any) => { jsonBody = body; return {}; } }; },
    json: (body: any) => { jsonBody = body; return {}; },
    getStatus: () => statusCode,
    getBody: () => jsonBody,
  } as any;
}

async function runAuthMiddleware(headers: Record<string, string>) {
  const req = createMockReq(headers);
  const res = createMockRes();
  let nextCalled = false;
  await authMiddleware(req, res, () => { nextCalled = true; });
  return { req, res, nextCalled };
}

async function main() {
  console.log('=== x-target-restaurant Header Security Test ===\n');

  const ts = Date.now();

  // Create two restaurants
  const restA = await prisma.restaurants.create({
    data: { name: `HeaderTest-A-${ts}`, slug: `headerta-${ts}`, subscription_status: 'ACTIVE' },
  });
  const restB = await prisma.restaurants.create({
    data: { name: `HeaderTest-B-${ts}`, slug: `headertb-${ts}`, subscription_status: 'ACTIVE' },
  });

  // Create SUPER_ADMIN staff in restaurant A
  const saStaff = await prisma.staff.create({
    data: {
      restaurant_id: restA.id,
      name: 'SA Header Test',
      role: 'SUPER_ADMIN',
      pin: '',
      hashed_pin: await bcrypt.hash('123456', 12),
      status: 'active',
    },
  });

  // Create MANAGER staff in restaurant A
  const mgrStaff = await prisma.staff.create({
    data: {
      restaurant_id: restA.id,
      name: 'Mgr Header Test',
      role: 'MANAGER',
      pin: '',
      hashed_pin: await bcrypt.hash('123456', 12),
      status: 'active',
    },
  });

  // Generate JWT tokens
  const saToken = jwtService.generateAccessToken(saStaff.id, restA.id, 'SUPER_ADMIN', saStaff.name);
  const mgrToken = jwtService.generateAccessToken(mgrStaff.id, restA.id, 'MANAGER', mgrStaff.name);

  // ================================================================
  // Test 1: SUPER_ADMIN with x-target-restaurant → restaurantId overridden
  // ================================================================
  console.log('\n--- Test 1: SUPER_ADMIN can override restaurant context ---');
  const { req: r1, nextCalled: nc1 } = await runAuthMiddleware({
    authorization: `Bearer ${saToken}`,
    'x-target-restaurant': restB.id,
  });
  assert('SUPER_ADMIN next() called', nc1 === true, `nextCalled=${nc1}`);
  assert('SUPER_ADMIN restaurantId overridden to target', r1.restaurantId === restB.id, `got ${r1.restaurantId}, expected ${restB.id}`);
  assert('SUPER_ADMIN original restaurantId preserved in staff', r1.staff?.restaurantId === restA.id, `got ${r1.staff?.restaurantId}`);

  // ================================================================
  // Test 2: Non-SUPER_ADMIN with x-target-restaurant → header IGNORED
  // ================================================================
  console.log('\n--- Test 2: Non-SUPER_ADMIN header is ignored ---');
  const { req: r2, nextCalled: nc2 } = await runAuthMiddleware({
    authorization: `Bearer ${mgrToken}`,
    'x-target-restaurant': restB.id,
  });
  assert('MANAGER next() called', nc2 === true, `nextCalled=${nc2}`);
  assert('MANAGER restaurantId NOT overridden (stays own)', r2.restaurantId === restA.id, `got ${r2.restaurantId}, expected ${restA.id}`);

  // ================================================================
  // Test 3: SUPER_ADMIN without header → restaurantId from JWT
  // ================================================================
  console.log('\n--- Test 3: SUPER_ADMIN without header uses JWT restaurant ---');
  const { req: r3 } = await runAuthMiddleware({
    authorization: `Bearer ${saToken}`,
  });
  assert('SUPER_ADMIN no header restaurantId from JWT', r3.restaurantId === restA.id, `got ${r3.restaurantId}, expected ${restA.id}`);

  // ================================================================
  // Test 4: SUPER_ADMIN with supportSession → header IGNORED
  // ================================================================
  console.log('\n--- Test 4: SUPER_ADMIN with supportSession ignores header ---');
  const req4 = createMockReq({
    authorization: `Bearer ${saToken}`,
    'x-target-restaurant': restB.id,
  });
  req4.supportSession = { id: 'support-123', restaurantId: restB.id };
  const res4 = createMockRes();
  let next4 = false;
  await authMiddleware(req4, res4, () => { next4 = true; });
  assert('SUPER_ADMIN + supportSession next() called', next4 === true);
  assert('SUPER_ADMIN + supportSession restaurantId NOT overridden', req4.restaurantId === restA.id, `got ${req4.restaurantId}, expected ${restA.id}`);

  // ================================================================
  // Test 5: Missing token → 401
  // ================================================================
  console.log('\n--- Test 5: Missing token → 401 ---');
  const { res: r5 } = await runAuthMiddleware({});
  assert('Missing token returns 401', r5.getStatus() === 401, `status=${r5.getStatus()}`);

  // Cleanup
  await prisma.staff.deleteMany({ where: { id: { in: [saStaff.id, mgrStaff.id] } } });
  await prisma.restaurants.deleteMany({ where: { id: { in: [restA.id, restB.id] } } });
  await prisma.$disconnect();

  console.log(`\n=== RESULTS: ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('UNCAUGHT:', err);
  process.exit(1);
});
