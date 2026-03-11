import "dotenv/config";

import { defaultHttpBaseUrl, optionalArg, parseCliArgs } from "./cli.js";
import { getOwnerAssetBalance, getOwnerBalance, listOwnerAssetBalances, loadWallet } from "./wallet-lib.js";

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const queryApiBaseUrl = optionalArg(args, "query-api") ?? defaultHttpBaseUrl(process.env.QUERY_PORT, 3001);
  const walletPath = optionalArg(args, "wallet");
  const ownerPubkeyHashHex = walletPath
    ? (await loadWallet(walletPath)).ownerPubkeyHashHex
    : optionalArg(args, "owner");
  const assetId = optionalArg(args, "asset-id");
  const allAssets = args.flags.has("all-assets");

  if (!ownerPubkeyHashHex) {
    throw new Error("provide --wallet <file> or --owner <ownerPubkeyHashHex>");
  }

  if (allAssets) {
    const balances = await listOwnerAssetBalances(queryApiBaseUrl, ownerPubkeyHashHex);
    console.log(
      JSON.stringify(
        {
          ownerPubkeyHashHex,
          balances,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (assetId) {
    const balance = await getOwnerAssetBalance(queryApiBaseUrl, ownerPubkeyHashHex, assetId);
    console.log(
      JSON.stringify(
        {
          ownerPubkeyHashHex,
          assetId,
          balance,
        },
        null,
        2,
      ),
    );
    return;
  }

  const balance = await getOwnerBalance(queryApiBaseUrl, ownerPubkeyHashHex);
  console.log(
    JSON.stringify(
      {
        ownerPubkeyHashHex,
        balance,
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
