import {
  decodeSignedTransaction,
  encodeSignedTransaction,
  fromHex,
  makeEmptyReplayState,
  outPointKey,
  toHex,
  type Block,
  type ProtocolVersion,
  type ReplayState,
} from "@worker-chain/core";

export const SNAPSHOT_KEY = "chain-snapshot";

export interface StoredReplayState {
  height: string;
  tipBlockHash: string;
  lastTimestampMs: string;
  utxos: Array<{
    txId: string;
    outputIndex: number;
    amount: string;
    ownerPubkeyHash: string;
    createdInBlockHeight: string;
    assetId?: string;
  }>;
  assets: Array<{
    assetId: string;
    createdInTxId: string;
    createdInBlockHeight: string;
  }>;
  assetSupplies: Array<{
    assetId: string;
    circulatingSupply: string;
  }>;
}

export interface StoredBlockRecord {
  header: {
    version: 1 | 2;
    chainId: string;
    height: string;
    prevBlockHash: string;
    timestampMs: string;
    txCount: number;
    bodyHash: string;
    sequencerPubkey: string;
  };
  txs: string[];
  blockHash: string;
  sequencerSignature: string;
}

export interface StoredMempoolEntry {
  txIdHex: string;
  rawTxHex: string;
  receivedAtMs: number;
}

export interface SequencerSnapshot {
  replayState: StoredReplayState;
  mempool: StoredMempoolEntry[];
  blocks: StoredBlockRecord[];
  publication: {
    lastPublishedHeight: string;
    lastPublishedBlockHash?: string;
  };
}

export function createEmptySequencerSnapshot(): SequencerSnapshot {
  return {
    replayState: serializeReplayState(makeEmptyReplayState()),
    mempool: [],
    blocks: [],
    publication: {
      lastPublishedHeight: "-1",
    },
  };
}

export function serializeReplayState(state: ReplayState): StoredReplayState {
  return {
    height: state.height.toString(),
    tipBlockHash: toHex(state.tipBlockHash),
    lastTimestampMs: (state.lastTimestampMs ?? -1n).toString(),
    utxos: [...state.utxos.values()].map((utxo) => ({
      txId: toHex(utxo.outPoint.txId),
      outputIndex: utxo.outPoint.outputIndex,
      amount: utxo.amount.toString(),
      ownerPubkeyHash: toHex(utxo.ownerPubkeyHash),
      createdInBlockHeight: utxo.createdInBlockHeight.toString(),
      ...(utxo.assetId ? { assetId: toHex(utxo.assetId) } : {}),
    })),
    assets: [...state.assets.values()].map((asset) => ({
      assetId: toHex(asset.assetId),
      createdInTxId: toHex(asset.createdInTxId),
      createdInBlockHeight: asset.createdInBlockHeight.toString(),
    })),
    assetSupplies: [...state.assetSupplies.entries()].map(([assetId, circulatingSupply]) => ({
      assetId,
      circulatingSupply: circulatingSupply.toString(),
    })),
  };
}

export function deserializeReplayState(stored: StoredReplayState): ReplayState {
  const state = makeEmptyReplayState();
  state.height = BigInt(stored.height);
  state.tipBlockHash = fromHex(stored.tipBlockHash);
  state.lastTimestampMs = BigInt(stored.lastTimestampMs);
  state.utxos = new Map(
    stored.utxos.map((utxo) => {
      const record = {
        outPoint: { txId: fromHex(utxo.txId), outputIndex: utxo.outputIndex },
        amount: BigInt(utxo.amount),
        ownerPubkeyHash: fromHex(utxo.ownerPubkeyHash),
        createdInBlockHeight: BigInt(utxo.createdInBlockHeight),
        ...(utxo.assetId ? { assetId: fromHex(utxo.assetId) } : {}),
      };
      return [outPointKey(record.outPoint), record];
    }),
  );
  state.assets = new Map(
    stored.assets.map((asset) => [
      asset.assetId,
      {
        assetId: fromHex(asset.assetId),
        createdInTxId: fromHex(asset.createdInTxId),
        createdInBlockHeight: BigInt(asset.createdInBlockHeight),
      },
    ]),
  );
  state.assetSupplies = new Map(
    stored.assetSupplies.map((supply) => [supply.assetId, BigInt(supply.circulatingSupply)]),
  );
  return state;
}

export function serializeBlockRecord(block: Block): StoredBlockRecord {
  return {
    header: {
      version: block.header.version,
      chainId: block.header.chainId,
      height: block.header.height.toString(),
      prevBlockHash: toHex(block.header.prevBlockHash),
      timestampMs: block.header.timestampMs.toString(),
      txCount: block.header.txCount,
      bodyHash: toHex(block.header.bodyHash),
      sequencerPubkey: toHex(block.header.sequencerPubkey),
    },
    txs: block.txs.map((tx) => toHex(encodeSignedTransaction(tx))),
    blockHash: toHex(block.blockHash),
    sequencerSignature: toHex(block.sequencerSignature),
  };
}

export function deserializeBlockRecord(stored: StoredBlockRecord): Block {
  return {
    header: {
      version: stored.header.version as ProtocolVersion,
      chainId: stored.header.chainId,
      height: BigInt(stored.header.height),
      prevBlockHash: fromHex(stored.header.prevBlockHash),
      timestampMs: BigInt(stored.header.timestampMs),
      txCount: stored.header.txCount,
      bodyHash: fromHex(stored.header.bodyHash),
      sequencerPubkey: fromHex(stored.header.sequencerPubkey),
    },
    txs: stored.txs.map((rawTxHex) => decodeSignedTransaction(fromHex(rawTxHex))),
    blockHash: fromHex(stored.blockHash),
    sequencerSignature: fromHex(stored.sequencerSignature),
  };
}
