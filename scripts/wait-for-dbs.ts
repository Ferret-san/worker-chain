import "dotenv/config";

import { Client } from "pg";

async function waitForDatabase(connectionString: string, label: string, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const client = new Client({ connectionString });
    try {
      await client.connect();
      await client.end();
      console.log(`[wait-for-dbs] ${label} is ready`);
      return;
    } catch {
      await client.end().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main(): Promise<void> {
  const timeoutMs = process.env.DB_WAIT_TIMEOUT_MS ? Number(process.env.DB_WAIT_TIMEOUT_MS) : 60_000;
  if (!process.env.VERIFIER_DATABASE_URL) {
    throw new Error("VERIFIER_DATABASE_URL is required");
  }
  await waitForDatabase(process.env.VERIFIER_DATABASE_URL, "verifier-db", timeoutMs);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
