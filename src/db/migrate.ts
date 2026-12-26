import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { pool } from './pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const MIGRATION_LOCK_ID = 72491023;

export async function runMigrations(db: Pool = pool): Promise<void> {
  const schemaPath = resolve(__dirname, 'schema.sql');
  const sql = await readFile(schemaPath, 'utf8');
  const client = await db.connect();
  try {
    // Advisory lock ensures concurrent container startups never race DDL
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    try {
      await client.query(sql);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
    }
  } finally {
    client.release();
  }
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
