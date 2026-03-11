import "dotenv/config";

import { randomBytes } from "node:crypto";

import { defaultHttpBaseUrl, optionalArg, parseCliArgs, requireArg } from "./cli.js";
import {
  createAssetCreateTransaction,
  fetchJson,
  loadWallet,
  resolveRecipientOwnerHashHex,
} from "./wallet-lib.js";

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const chainId = requireArg(args, "chain-id", process.env.CHAIN_ID);
  const recipientWalletPath = optionalArg(args, "to-wallet");
  const ownerPubkeyHashHex = resolveRecipientOwnerHashHex({
    ...(optionalArg(args, "to-owner") ? { toOwnerPubkeyHashHex: optionalArg(args, "to-owner")! } : {}),
    ...(recipientWalletPath ? { toWallet: await loadWallet(recipientWalletPath) } : {}),
    ...(optionalArg(args, "to-pubkey") ? { toPublicKeyHex: optionalArg(args, "to-pubkey")! } : {}),
  });
  const amount = BigInt(requireArg(args, "amount"));
  const assetIdHex = optionalArg(args, "asset-id") ?? randomBytes(32).toString("hex");
  const sequencerApiBaseUrl =
    optionalArg(args, "sequencer-api") ?? defaultHttpBaseUrl(process.env.SEQUENCER_PORT, 3000);
  const adminToken = requireArg(args, "admin-token", process.env.ADMIN_TOKEN);

  const created = createAssetCreateTransaction({
    chainId,
    assetIdHex,
    outputs: [{ amount, ownerPubkeyHashHex: ownerPubkeyHashHex }],
  });

  const response = await fetchJson(`${sequencerApiBaseUrl}/v2/admin/tx`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-admin-token": adminToken,
    },
    body: JSON.stringify({ rawTxHex: created.rawTxHex }),
  });

  console.log(
    JSON.stringify(
      {
        chainId,
        assetIdHex,
        txIdHex: created.txIdHex,
        rawTxHex: created.rawTxHex,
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
