import { computeTxId, decodeSignedTransaction, fromHex, toHex } from "@worker-chain/core";
import type { PublicChainReader } from "@worker-chain/publisher";

import { NATIVE_PAYMENT_ASSET, type PaymentVerificationResult, type QuoteRecord } from "./types.js";

function outputAsset(output: { assetId?: Uint8Array }): string {
  return output.assetId ? toHex(output.assetId) : NATIVE_PAYMENT_ASSET;
}

export async function verifyPaymentProof(
  publicChain: PublicChainReader,
  quote: QuoteRecord,
  txId: string,
): Promise<PaymentVerificationResult> {
  const proof = await publicChain.getPublishedTransactionByTxId(txId);
  if (!proof) {
    return {
      ok: false,
      code: "PAYMENT_TX_NOT_FOUND",
      message: "payment transaction is not present in published finalized data",
    };
  }

  if (proof.transaction.blockHeight !== proof.block.height || proof.block.txIds[proof.transaction.txIndex] !== txId) {
    return {
      ok: false,
      code: "PAYMENT_TX_NOT_IN_BLOCK",
      message: "payment transaction does not match its published finalized block",
    };
  }

  let tx;
  try {
    tx = decodeSignedTransaction(fromHex(proof.transaction.rawTxHex));
  } catch (error) {
    return {
      ok: false,
      code: "PAYMENT_TX_DECODE_FAILED",
      message: error instanceof Error ? error.message : "payment transaction could not be decoded",
    };
  }

  const recomputedTxId = toHex(computeTxId(tx));
  if (recomputedTxId !== txId || proof.transaction.txId !== txId) {
    return {
      ok: false,
      code: "PAYMENT_TX_ID_MISMATCH",
      message: "payment transaction id does not match the published raw transaction",
    };
  }

  if (tx.txType !== "transfer") {
    return {
      ok: false,
      code: "PAYMENT_TX_TYPE_INVALID",
      message: "payment proof must reference a transfer transaction",
    };
  }

  const treasuryOutputs = tx.outputs.filter(
    (output) => toHex(output.ownerPubkeyHash) === quote.treasuryOwnerPubkeyHash,
  );
  if (treasuryOutputs.length === 0) {
    return {
      ok: false,
      code: "PAYMENT_PAYEE_MISMATCH",
      message: "payment transaction does not pay the configured treasury owner hash",
    };
  }

  const assetMatchedOutputs = treasuryOutputs.filter((output) => outputAsset(output) === quote.asset);
  if (assetMatchedOutputs.length === 0) {
    return {
      ok: false,
      code: "PAYMENT_ASSET_MISMATCH",
      message: quote.asset === NATIVE_PAYMENT_ASSET
        ? "payment transaction does not use the expected native asset"
        : "payment transaction does not use the configured payment asset",
    };
  }

  const amountMatchedOutput = assetMatchedOutputs.find((output) => output.amount.toString() === quote.amount);
  if (!amountMatchedOutput) {
    return {
      ok: false,
      code: "PAYMENT_AMOUNT_MISMATCH",
      message: "payment transaction does not include the exact quoted amount",
    };
  }

  return { ok: true };
}
