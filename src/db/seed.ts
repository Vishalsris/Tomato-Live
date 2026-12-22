import { randomBytes, scryptSync } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { pool, withTransaction } from './pool.js';

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export const DEMO_IDS = {
  admin: '00000000-0000-4000-8000-000000000001',
  customer: '00000000-0000-4000-8000-000000000002',
  restaurant1: '00000000-0000-4000-8000-000000000011',
  restaurant2: '00000000-0000-4000-8000-000000000012',
  rider1: '00000000-0000-4000-8000-000000000021',
  rider2: '00000000-0000-4000-8000-000000000022',
  rider3: '00000000-0000-4000-8000-000000000023',
};

export async function runSeed(db: Pool = pool): Promise<void> {
  const demoPassword = process.env.DEMO_PASSWORD;
  if (!demoPassword || demoPassword.trim().length < 8) {
    throw new Error('DEMO_PASSWORD environment variable must be set (min 8 chars) to run seed.');
  }
  const demoPasswordHash = hashPassword(demoPassword);

  await withTransaction(db, async (client) => {
    const users = [
      { id: DEMO_IDS.admin, email: 'admin@tomatolive.demo', name: 'City Ops Admin', role: 'admin' },
      { id: DEMO_IDS.customer, email: 'customer@tomatolive.demo', name: 'Ananya Rao', role: 'customer' },
      { id: DEMO_IDS.restaurant1, email: 'nonna@tomatolive.demo', name: 'Nonna Tomato Pizzeria', role: 'restaurant' },
      { id: DEMO_IDS.restaurant2, email: 'masala@tomatolive.demo', name: 'Indiranagar Spice House', role: 'restaurant' },
      { id: DEMO_IDS.rider1, email: 'rider1@tomatolive.demo', name: 'Karthik M', role: 'rider' },
      { id: DEMO_IDS.rider2, email: 'rider2@tomatolive.demo', name: 'Priya S', role: 'rider' },
      { id: DEMO_IDS.rider3, email: 'rider3@tomatolive.demo', name: 'Arjun V', role: 'rider' },
    ];

    for (const u of users) {
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, role, is_demo, is_eval)
         VALUES ($1, $2, $3, $4, $5, true, false)
         ON CONFLICT (email) DO NOTHING`,
        [u.id, u.email, demoPasswordHash, u.name, u.role],
      );
    }

    // Bengaluru central city coords (MG Road / Indiranagar)
    await client.query(
      `INSERT INTO restaurants (id, name, address, lat, lng, avg_prep_minutes, is_open)
       VALUES
         ($1, 'Nonna Tomato Pizzeria', '12 Church Street, Bengaluru', 12.9752, 77.6048, 14, true),
         ($2, 'Indiranagar Spice House', '100 Feet Road, Indiranagar', 12.9719, 77.6412, 16, true)
       ON CONFLICT (id) DO NOTHING`,
      [DEMO_IDS.restaurant1, DEMO_IDS.restaurant2],
    );

    const menuItems = [
      // Restaurant 1
      ['10000000-0000-4000-8000-000000000101', DEMO_IDS.restaurant1, 'Margherita DOP', 'San Marzano tomatoes, fior di latte, basil', 39900, 'Pizzas', 12],
      ['10000000-0000-4000-8000-000000000102', DEMO_IDS.restaurant1, 'Spicy Diavola', 'Wood-fired salami, chili oil, mozzarella', 47900, 'Pizzas', 14],
      ['10000000-0000-4000-8000-000000000103', DEMO_IDS.restaurant1, 'Garlic Knot Basket', 'Warm rosemary garlic knots & marinara', 19900, 'Sides', 8],
      ['10000000-0000-4000-8000-000000000104', DEMO_IDS.restaurant1, 'Tiramisu Jar', 'Espresso-soaked mascarpone dessert', 24900, 'Desserts', 5],
      // Restaurant 2
      ['10000000-0000-4000-8000-000000000201', DEMO_IDS.restaurant2, 'Butter Chicken Bowl', 'Smoked makhani gravy with jeera rice', 34900, 'Bowls', 14],
      ['10000000-0000-4000-8000-000000000202', DEMO_IDS.restaurant2, 'Paneer Tikka Wrap', 'Charred paneer, mint chutney, pickled onion', 25900, 'Wraps', 10],
      ['10000000-0000-4000-8000-000000000203', DEMO_IDS.restaurant2, 'Hyderabadi Veg Biryani', 'Slow-dum saffron rice with raita', 32900, 'Biryani', 15],
      ['10000000-0000-4000-8000-000000000204', DEMO_IDS.restaurant2, 'Mango Lassi', 'Thick Alphonso mango yogurt drink', 14900, 'Drinks', 4],
    ];

    for (const [id, restaurantId, name, desc, priceCents, category, prepMin] of menuItems) {
      await client.query(
        `INSERT INTO menu_items (id, restaurant_id, name, description, price_cents, category, prep_minutes, available)
         VALUES ($1, $2, $3, $4, $5, $6, $7, true)
         ON CONFLICT (id) DO NOTHING`,
        [id, restaurantId, name, desc, priceCents, category, prepMin],
      );
    }

    // Demo riders stay OFFLINE (is_online = false) and are NOT placed in Redis GEO/lastseen
    // so they never receive eval orders unless a demo rush is explicitly started.
    for (const riderId of [DEMO_IDS.rider1, DEMO_IDS.rider2, DEMO_IDS.rider3]) {
      await client.query(
        `INSERT INTO riders (id, capacity, active_load, pending_offers, vehicle_type, is_online, smoothed_speed_kmh)
         VALUES ($1, 2, 0, 0, 'bike', false, 20)
         ON CONFLICT (id) DO NOTHING`,
        [riderId],
      );
    }
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runSeed()
    .then(async () => {
      console.log('Seed completed (demo riders remain offline).');
      await pool.end();
    })
    .catch(async (err) => {
      console.error('Seed failed:', err);
      await pool.end();
      process.exit(1);
    });
}
