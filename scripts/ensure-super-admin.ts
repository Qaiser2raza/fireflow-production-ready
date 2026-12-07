import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';

const prisma = new PrismaClient();

async function ensureSuperAdmin() {
  const email = process.env.SUPER_ADMIN_EMAIL;
  const password = process.env.SUPER_ADMIN_PASSWORD;

  if (!email || !password) {
    console.error('ERROR: SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD must be set in .env');
    process.exit(1);
  }

  console.log('🏗️  Ensuring Super Admin account in fireflow_local...');
  console.log('   Email:', email);

  // 1. Ensure HQ restaurant exists
  const hqRestaurant = await prisma.restaurants.upsert({
    where: { slug: 'fireflow-hq' },
    update: { name: 'Fireflow HQ', is_active: true },
    create: {
      name: 'Fireflow HQ',
      slug: 'fireflow-hq',
      currency: 'PKR',
      address: 'System Management',
      phone: '0000000000',
      is_active: true,
      subscription_status: 'ACTIVE',
      subscription_plan: 'PREMIUM',
    },
  });

  console.log('   HQ Restaurant:', hqRestaurant.id, '(' + hqRestaurant.slug + ')');

  // 2. Hash the password
  const passwordHash = await bcrypt.hash(password, 12);

  // 3. Upsert SUPER_ADMIN staff — ensure they are attached to the HQ restaurant
  //    so refresh_tokens and audit_logs (non-null FK to restaurants) can be written.
  const normalizedEmail = email.toLowerCase().trim();

  let admin = await prisma.staff.findFirst({
    where: { email: normalizedEmail, role: 'SUPER_ADMIN' },
  });

  if (admin) {
    await prisma.staff.update({
      where: { id: admin.id },
      data: {
        restaurant_id: hqRestaurant.id,
        email: normalizedEmail,
        password_hash: passwordHash,
        role: 'SUPER_ADMIN',
        status: 'active',
        is_email_verified: true,
        name: 'SaaS System Admin',
      },
    });
    console.log('   ✅ Updated existing SUPER_ADMIN staff:', admin.id, '-> HQ restaurant:', hqRestaurant.id);
  } else {
    admin = await prisma.staff.create({
      data: {
        restaurant_id: hqRestaurant.id,
        name: 'SaaS System Admin',
        email: normalizedEmail,
        role: 'SUPER_ADMIN',
        pin: '000000',
        status: 'active',
        is_email_verified: true,
        password_hash: passwordHash,
      },
    });
    console.log('   ✅ Created new SUPER_ADMIN staff:', admin.id, 'at HQ restaurant:', hqRestaurant.id);
  }

  // 4. Deactivate any leftover *.fixtures.fireflow.invalid SUPER_ADMIN rows
  const deactivated = await prisma.staff.updateMany({
    where: {
      role: 'SUPER_ADMIN',
      email: { endsWith: '@fixtures.fireflow.invalid' },
      status: { not: 'inactive' },
    },
    data: { status: 'inactive' },
  });
  console.log('   🧹 Deactivated', deactivated.count, 'fixtures.fireflow.invalid SUPER_ADMIN row(s)');

  console.log('✅ Super Admin bootstrap complete');
  console.log('   Login email:', normalizedEmail);
  console.log('   Login role: SUPER_ADMIN');

  await prisma.$disconnect();
}

ensureSuperAdmin().catch((err) => {
  console.error('❌ Super Admin bootstrap failed:', err);
  process.exit(1);
});
