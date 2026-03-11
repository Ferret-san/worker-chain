import "dotenv/config";

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { Client } from "pg";
import { z } from "zod";

const envSchema = z.object({
  VERIFIER_DATABASE_URL: z.string().min(1),
});

const migrationFiles = ["003_indexer.sql", "005_indexer_v2.sql"] as const;

async function ensureMigrationTable(client: Client): Promise<void> {
  await client.query(`
    create table if not exists public.schema_migrations (
      filename text primary key,
      applied_at timestamptz not null default now()
    )
  `);
}

async function main(): Promise<void> {
  const env = envSchema.parse(process.env);
  const client = new Client({ connectionString: env.VERIFIER_DATABASE_URL });
  await client.connect();
  try {
    await ensureMigrationTable(client);
    for (const filename of migrationFiles) {
      const existing = await client.query<{ filename: string }>(
        "select filename from public.schema_migrations where filename = $1",
        [filename],
      );
      if (existing.rowCount && existing.rows[0]) {
        continue;
      }
      const sql = await readFile(join(process.cwd(), "db", "migrations", filename), "utf8");
      await client.query("begin");
      await client.query(sql);
      await client.query("insert into public.schema_migrations (filename) values ($1)", [filename]);
      await client.query("commit");
      console.log(`[migrate] applied ${filename} to verifier`);
    }
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
