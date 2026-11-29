import { readFile } from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import { getPool, shutdown } from '../src/db/postgres';

async function migrate(): Promise<void> {
  dotenv.config({ path: path.resolve(process.cwd(), '.env'), quiet: true });
  const schemaPath = path.resolve(process.cwd(), 'Scripts/schema-v2.sql');
  const schema = await readFile(schemaPath, 'utf8');
  await getPool().query(schema);
  console.log('MARK incident and event schema is ready.');
}

migrate().catch(error => {
  console.error(`MARK schema migration failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}).finally(shutdown);
