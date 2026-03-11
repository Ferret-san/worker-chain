import "dotenv/config";

import { defaultHttpBaseUrl, optionalArg, parseCliArgs, requireArg } from "./cli.js";
import { createBurnFromUtxos, fetchJson, getOwnerAssetUtxos, loadWallet } from "./wallet-lib.js";

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const chainId = requireArg(args, "chain-id", process.env.CHAIN_ID);
  const assetIdHex = requireArg(args, "asset-id");
  const senderWallet = await loadWallet(requireArg(args, "from-wallet"));
  const amount = BigInt(requireArg(args, "amount"));
  const queryApiBaseUrl = optionalArg(args, "query-api") ?? defaultHttpBaseUrl(process.env.QUERY_PORT, 3001);
  const sequencerApiBaseUrl =
    optionalArg(args, "sequencer-api") ?? defaultHttpBaseUrl(process.env.SEQUENCER_PORT, 3000);

  const utxos = await getOwnerAssetUtxos(queryApiBaseUrl, senderWallet.ownerPubkeyHashHex, assetIdHex);
  const created = createBurnFromUtxos({
    chainId,
    senderWallet,
    amount,
    utxos,
    assetIdHex,
  });

  const response = await fetchJson(`${sequencerApiBaseUrl}/v2/tx`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rawTxHex: created.rawTxHex }),
  });

  console.log(
    JSON.stringify(
      {
        chainId,
        assetIdHex,
        txIdHex: created.txIdHex,
        rawTxHex: created.rawTxHex,
        burnedAmount: amount.toString(),
        submission: response,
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
