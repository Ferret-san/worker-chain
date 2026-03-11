import "dotenv/config";

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { defaultHttpBaseUrl, optionalArg, parseCliArgs, requireArg } from "./cli.js";
import {
  createTransferFromUtxos,
  fetchJson,
  getOwnerAssetUtxos,
  getOwnerUtxos,
  loadWallet,
  resolveRecipientOwnerHashHex,
  type OwnerUtxo,
} from "./wallet-lib.js";

function utxoKey(utxo: Pick<OwnerUtxo, "txId" | "outputIndex">): string {
  return `${utxo.txId}:${utxo.outputIndex}`;
}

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
  const count = Number(requireArg(args, "count"));
  const spacingMs = Number(optionalArg(args, "spacing-ms", "5"));
  const queryApiBaseUrl = optionalArg(args, "query-api") ?? defaultHttpBaseUrl(process.env.QUERY_PORT, 3001);
  const sequencerApiBaseUrl =
    optionalArg(args, "sequencer-api") ?? defaultHttpBaseUrl(process.env.SEQUENCER_PORT, 3000);
  const out = optionalArg(args, "out");

  if (!Number.isInteger(count) || count <= 0) {
    throw new Error("--count must be a positive integer");
  }
  if (!Number.isFinite(spacingMs) || spacingMs < 0) {
    throw new Error("--spacing-ms must be a non-negative number");
  }

  let virtualUtxos = version === 2
    ? await getOwnerAssetUtxos(
        queryApiBaseUrl,
        senderWallet.ownerPubkeyHashHex,
        requireArg(args, "asset-id", assetId),
      )
    : await getOwnerUtxos(queryApiBaseUrl, senderWallet.ownerPubkeyHashHex);
  const planned = [];

  for (let index = 0; index < count; index += 1) {
    const created = createTransferFromUtxos({
      version,
      chainId,
      senderWallet,
      recipientOwnerPubkeyHashHex,
      amount,
      utxos: virtualUtxos,
      ...(version === 2 ? { assetIdHex: requireArg(args, "asset-id", assetId) } : {}),
    });
    planned.push({
      index,
      txIdHex: created.txIdHex,
      rawTxHex: created.rawTxHex,
      selectedInputAmount: created.selectedInputAmount,
      changeAmount: created.changeAmount,
    });

    const spentKeys = new Set(created.selectedInputs.map((utxo) => utxoKey(utxo)));
    virtualUtxos = virtualUtxos.filter((utxo) => !spentKeys.has(utxoKey(utxo)));
    if (BigInt(created.changeAmount) > 0n) {
      virtualUtxos.push({
        txId: created.txIdHex,
        outputIndex: 1,
        amount: created.changeAmount,
        ownerPubkeyHash: senderWallet.ownerPubkeyHashHex,
        createdInBlockHeight: "-1",
        ...(version === 2 ? { assetId: requireArg(args, "asset-id", assetId) } : {}),
      });
    }
  }

  const submitted = [];
  for (const plan of planned) {
    const response = await fetchJson(`${sequencerApiBaseUrl}/${version === 2 ? "v2" : "v1"}/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rawTxHex: plan.rawTxHex }),
    });
    submitted.push({
      index: plan.index,
      txIdHex: plan.txIdHex,
      submission: response,
    });
    console.log(
      `[tx:burst] submitted ${plan.index + 1}/${count} txId=${plan.txIdHex} selectedInputAmount=${plan.selectedInputAmount}`,
    );
    if (spacingMs > 0 && plan.index < planned.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, spacingMs));
    }
  }

  const result = {
    version,
    chainId,
    fromOwnerPubkeyHashHex: senderWallet.ownerPubkeyHashHex,
    toOwnerPubkeyHashHex: recipientOwnerPubkeyHashHex,
    amountPerTransaction: amount.toString(),
    ...(version === 2 ? { assetId } : {}),
    count,
    spacingMs,
    planned,
    submitted,
  };

  if (out) {
    const resolved = resolve(out);
    await mkdir(dirname(resolved), { recursive: true });
    await writeFile(resolved, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`wrote burst submission ${out}`);
  }

  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
