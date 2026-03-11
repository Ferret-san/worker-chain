import dotenv from "dotenv";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";
import { z } from "zod";

import { buildQueryServer } from "./app.js";

dotenv.config({ path: fileURLToPath(new URL("../../../.env", import.meta.url)), quiet: true });

function isRetryableStartupError(message: string): boolean {
  return [
    "ECONNREFUSED",
    "connect ENOENT",
    "getaddrinfo",
    "Connection terminated unexpectedly",
    "database system is starting up",
    "the database system is starting up",
    "terminating connection",
    "timeout expired",
  ].some((pattern) => message.includes(pattern));
}

async function waitForStartup(label: string, action: () => Promise<void>): Promise<void> {
  const retryMs = Number(process.env.STARTUP_RETRY_MS ?? 1000);
  const timeoutMs = Number(process.env.STARTUP_TIMEOUT_MS ?? 60_000);
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (true) {
    try {
      await action();
      return;
    } catch (error) {
      attempt += 1;
      const message = error instanceof Error ? error.message : String(error);
      if (!isRetryableStartupError(message)) {
        throw error;
      }
      if (Date.now() >= deadline) {
        throw error;
      }
      console.error(`[${label}] waiting for database (${attempt}): ${message}`);
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

const envSchema = z.object({
  VERIFIER_DATABASE_URL: z.string().min(1),
  QUERY_PORT: z.string().regex(/^\d+$/u).default("3001").transform((value) => Number(value)),
  HOST: z.string().default("0.0.0.0"),
});

async function main(): Promise<void> {
  const env = envSchema.parse(process.env);
  const pool = new Pool({ connectionString: env.VERIFIER_DATABASE_URL });
  await waitForStartup("query-api", async () => {
    await pool.query("select 1");
  });
  const app = buildQueryServer(pool);

  await app.listen({ port: env.QUERY_PORT, host: env.HOST });

  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
