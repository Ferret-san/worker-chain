import "dotenv/config";

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { defaultHttpBaseUrl, optionalArg, parseCliArgs, requireArg } from "./cli.js";
import {
  createTransferFromUtxos,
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
  const out = optionalArg(args, "out");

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

  const result = {
    version,
    chainId,
    fromOwnerPubkeyHashHex: senderWallet.ownerPubkeyHashHex,
    toOwnerPubkeyHashHex: recipientOwnerPubkeyHashHex,
    amount: amount.toString(),
    ...(version === 2 ? { assetId } : {}),
    selectedInputAmount: created.selectedInputAmount,
    txIdHex: created.txIdHex,
    rawTxHex: created.rawTxHex,
  };

  if (out) {
    const resolved = resolve(out);
    await mkdir(dirname(resolved), { recursive: true });
    await writeFile(resolved, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`wrote transfer ${out}`);
  }
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
