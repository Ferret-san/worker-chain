import {
  computeTxId,
  decodeSignedTransaction,
  encodeSignedTransaction,
  fromHex,
  toHex,
  type Block,
  type ProtocolVersion,
} from "@worker-chain/core";

import type {
  AssetDocument,
  BlockDocument,
  PublishedBlockDocuments,
  TransactionDocument,
  TxInputDocument,
  TxOutputDocument,
} from "./types.js";

const U64_WIDTH = 20;
const U32_WIDTH = 10;

function padUnsigned(value: bigint | number, width: number): string {
  const normalized = typeof value === "bigint" ? value.toString() : Math.trunc(value).toString();
  return normalized.padStart(width, "0");
}

export function heightKey(height: bigint): string {
  return padUnsigned(height, U64_WIDTH);
}

export function txOrderKey(height: bigint, txIndex: number): string {
  return `${heightKey(height)}:${padUnsigned(txIndex, U32_WIDTH)}`;
}

export function blockToPublicDocuments(block: Block): PublishedBlockDocuments {
  const blockHeight = block.header.height;
  const blockHeightString = blockHeight.toString();
  const blockDocument: BlockDocument = {
    id: `block:${blockHeightString}`,
    height: blockHeightString,
    heightKey: heightKey(blockHeight),
    version: block.header.version,
    chainId: block.header.chainId,
    blockHash: toHex(block.blockHash),
    prevBlockHash: toHex(block.header.prevBlockHash),
    bodyHash: toHex(block.header.bodyHash),
    sequencerPubkey: toHex(block.header.sequencerPubkey),
    sequencerSignature: toHex(block.sequencerSignature),
    txCount: block.header.txCount,
    timestampMs: block.header.timestampMs.toString(),
    txIds: block.txs.map((tx) => toHex(computeTxId(tx))),
  };

  const transactions: TransactionDocument[] = [];
  const txInputs: TxInputDocument[] = [];
  const txOutputs: TxOutputDocument[] = [];
  const assets: AssetDocument[] = [];

  for (let txIndex = 0; txIndex < block.txs.length; txIndex += 1) {
    const tx = block.txs[txIndex]!;
    const txIdHex = toHex(computeTxId(tx));
    transactions.push({
      id: `tx:${txIdHex}`,
      txId: txIdHex,
      blockHeight: blockHeightString,
      blockHeightKey: heightKey(blockHeight),
      txIndex,
      txOrderKey: txOrderKey(blockHeight, txIndex),
      version: tx.version,
      chainId: tx.chainId,
      txType: tx.txType,
      inputCount: tx.inputs.length,
      outputCount: tx.outputs.length,
      rawTxHex: toHex(encodeSignedTransaction(tx)),
    });

    for (let inputIndex = 0; inputIndex < tx.inputs.length; inputIndex += 1) {
      const input = tx.inputs[inputIndex]!;
      const witness = tx.witnesses[inputIndex]!;
      txInputs.push({
        id: `txin:${txIdHex}:${inputIndex}`,
        txId: txIdHex,
        blockHeight: blockHeightString,
        txIndex,
        inputIndex,
        prevTxId: toHex(input.txId),
        prevOutputIndex: input.outputIndex,
        pubkey: toHex(witness.pubkey),
        signature: toHex(witness.signature),
      });
    }

    for (let outputIndex = 0; outputIndex < tx.outputs.length; outputIndex += 1) {
      const output = tx.outputs[outputIndex]!;
      txOutputs.push({
        id: `txout:${txIdHex}:${outputIndex}`,
        txId: txIdHex,
        blockHeight: blockHeightString,
        txIndex,
        outputIndex,
        amount: output.amount.toString(),
        ownerPubkeyHash: toHex(output.ownerPubkeyHash),
        lockType: output.lockType,
        ...(output.assetId ? { assetId: toHex(output.assetId) } : {}),
      });
    }

    if (tx.version === 2 && tx.txType === "asset_create") {
      const assetIdHex = toHex(tx.outputs[0]!.assetId!);
      assets.push({
        id: `asset:${assetIdHex}`,
        assetId: assetIdHex,
        createdInTxId: txIdHex,
        createdInBlockHeight: blockHeightString,
        createdInBlockHeightKey: heightKey(blockHeight),
      });
    }
  }

  return {
    block: blockDocument,
    transactions,
    txInputs,
    txOutputs,
    assets,
  };
}

export function blockFromPublicDocuments(
  blockDocument: BlockDocument,
  transactionDocuments: readonly TransactionDocument[],
): Block {
  const txs = transactionDocuments
    .slice()
    .sort((left, right) => left.txIndex - right.txIndex)
    .map((document) => {
      const tx = decodeSignedTransaction(fromHex(document.rawTxHex));
      const computedTxId = toHex(computeTxId(tx));
      if (computedTxId !== document.txId) {
        throw new Error(`published tx id mismatch for ${document.txId}`);
      }
      return tx;
    });

  const block: Block = {
    header: {
      version: blockDocument.version as ProtocolVersion,
      chainId: blockDocument.chainId,
      height: BigInt(blockDocument.height),
      prevBlockHash: fromHex(blockDocument.prevBlockHash),
      timestampMs: BigInt(blockDocument.timestampMs),
      txCount: blockDocument.txCount,
      bodyHash: fromHex(blockDocument.bodyHash),
      sequencerPubkey: fromHex(blockDocument.sequencerPubkey),
    },
    txs,
    blockHash: fromHex(blockDocument.blockHash),
    sequencerSignature: fromHex(blockDocument.sequencerSignature),
  };

  if (blockDocument.txIds.length !== txs.length) {
    throw new Error(`published block ${blockDocument.height} tx count mismatch`);
  }
  for (let txIndex = 0; txIndex < txs.length; txIndex += 1) {
    const expectedTxId = blockDocument.txIds[txIndex];
    const actualTxId = toHex(computeTxId(txs[txIndex]!));
    if (expectedTxId !== actualTxId) {
      throw new Error(`published block ${blockDocument.height} tx ordering mismatch`);
    }
  }

  return block;
}
