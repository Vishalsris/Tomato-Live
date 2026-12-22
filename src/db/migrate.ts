import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { pool } from './pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export async function runMigrations(db: Pool = pool): Promise<void> {
  const schemaPath = resolve(__dirname, 'schema.sql');
  const sql = await readFile(schemaPath, 'utf8');
  await db.query(sql);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === __filename;
if (isMain) {
  runMigrations()
    .then(async () => {
      console.log('Migrations applied successfully.');
      await pool.end();
    })
    .catch(async (err) => {
      console.error('Migration failed:', err);
      await pool.end();
      process.exit(1);
    });
}
