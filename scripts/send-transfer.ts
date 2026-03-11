import "dotenv/config";

import { defaultHttpBaseUrl, optionalArg, parseCliArgs, requireArg } from "./cli.js";
import {
  createTransferFromUtxos,
  fetchJson,
  getOwnerAssetUtxos,
  getOwnerUtxos,
  loadWallet,
  resolveRecipientOwnerHashHex,
} from "./wallet-lib.js";

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const chainId = requireArg(args, "chain-id", process.env.CHAIN_ID);
  const version = (optionalArg(args, "version", process.env.CHAIN_VERSION ?? "1") === "2" ? 2 : 1) as 1 | 2;
  const senderWallet = await loadWallet(requireArg(args, "from-wallet"));
  const recipientWalletPath = optionalArg(args, "to-wallet");
  const recipientOwnerPubkeyHashHex = resolveRecipientOwnerHashHex({
    ...(optionalArg(args, "to-owner") ? { toOwnerPubkeyHashHex: optionalArg(args, "to-owner")! } : {}),
    ...(recipientWalletPath ? { toWallet: await loadWallet(recipientWalletPath) } : {}),
    ...(optionalArg(args, "to-pubkey") ? { toPublicKeyHex: optionalArg(args, "to-pubkey")! } : {}),
  });
  const amount = BigInt(requireArg(args, "amount"));
  const assetId = optionalArg(args, "asset-id");
  const queryApiBaseUrl = optionalArg(args, "query-api") ?? defaultHttpBaseUrl(process.env.QUERY_PORT, 3001);
  const sequencerApiBaseUrl =
    optionalArg(args, "sequencer-api") ?? defaultHttpBaseUrl(process.env.SEQUENCER_PORT, 3000);

  const utxos = version === 2
    ? await getOwnerAssetUtxos(
        queryApiBaseUrl,
        senderWallet.ownerPubkeyHashHex,
        requireArg(args, "asset-id", assetId),
      )
    : await getOwnerUtxos(queryApiBaseUrl, senderWallet.ownerPubkeyHashHex);
  const created = createTransferFromUtxos({
    version,
    chainId,
    senderWallet,
    recipientOwnerPubkeyHashHex,
    amount,
    utxos,
    ...(version === 2 ? { assetIdHex: requireArg(args, "asset-id", assetId) } : {}),
  });

  const response = await fetchJson(`${sequencerApiBaseUrl}/${version === 2 ? "v2" : "v1"}/tx`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rawTxHex: created.rawTxHex }),
  });

  console.log(
    JSON.stringify(
      {
        version,
        chainId,
        ...(version === 2 ? { assetId } : {}),
        txIdHex: created.txIdHex,
        rawTxHex: created.rawTxHex,
        selectedInputAmount: created.selectedInputAmount,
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
