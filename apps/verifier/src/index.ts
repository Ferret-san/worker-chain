import dotenv from "dotenv";
import { fileURLToPath } from "node:url";

import { createOnchainDbPublicChainStore } from "@worker-chain/publisher";

import { loadVerifierConfig } from "./config.js";
import { VerifierService } from "./service.js";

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
      console.error(`[${label}] waiting for dependency (${attempt}): ${message}`);
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

async function main(): Promise<void> {
  const { env, chainConfig, onchainDb, initialState } = loadVerifierConfig(process.env);
  const service = new VerifierService(
    createOnchainDbPublicChainStore(onchainDb),
    env.VERIFIER_DATABASE_URL,
    chainConfig,
    initialState,
    env.VERIFY_INTERVAL_MS,
  );
  await waitForStartup("verifier", async () => {
    await service.initialize();
  });
  if (env.VERIFIER_REBUILD_ON_START || process.argv.includes("--rebuild")) {
    await waitForStartup("verifier", async () => {
      await service.rebuildFromScratch();
    });
  }
  service.start();

  const shutdown = async () => {
    await service.stop();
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
