import "dotenv/config";

import { defaultHttpBaseUrl, optionalArg, parseCliArgs } from "./cli.js";
import { getOwnerAssetUtxos, getOwnerUtxos, loadWallet } from "./wallet-lib.js";

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const queryApiBaseUrl = optionalArg(args, "query-api") ?? defaultHttpBaseUrl(process.env.QUERY_PORT, 3001);
  const walletPath = optionalArg(args, "wallet");
  const ownerPubkeyHashHex = walletPath
    ? (await loadWallet(walletPath)).ownerPubkeyHashHex
    : optionalArg(args, "owner");
  const assetId = optionalArg(args, "asset-id");

  if (!ownerPubkeyHashHex) {
    throw new Error("provide --wallet <file> or --owner <ownerPubkeyHashHex>");
  }

  const utxos = assetId
    ? await getOwnerAssetUtxos(queryApiBaseUrl, ownerPubkeyHashHex, assetId)
    : await getOwnerUtxos(queryApiBaseUrl, ownerPubkeyHashHex);
  console.log(
    JSON.stringify(
      {
        ownerPubkeyHashHex,
        ...(assetId ? { assetId } : {}),
        utxos,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
