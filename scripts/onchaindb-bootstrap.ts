import "dotenv/config";

import { createOnchainDbPublicChainStore, loadOnchainDbConfig } from "../apps/publisher/src/index.js";

async function main(): Promise<void> {
  const store = createOnchainDbPublicChainStore(loadOnchainDbConfig(process.env));
  await store.ensureSchema();
  console.log("ensured OnchainDB collections and indexes");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
