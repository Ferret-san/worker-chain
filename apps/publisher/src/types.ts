import type { Block } from "@worker-chain/core";

export interface PublicChainReader {
  ensureSchema(): Promise<void>;
  getBlockByHeight(height: bigint): Promise<Block | null>;
  getPublishedTransactionByTxId(txId: string): Promise<PublishedTransactionProof | null>;
}

export interface PublicChainPublisher {
  ensureSchema(): Promise<void>;
  publishBlock(block: Block): Promise<void>;
}

export interface PublicChainStore extends PublicChainReader, PublicChainPublisher {}

export interface BlockDocument {
  id: string;
  height: string;
  heightKey: string;
  version: 1 | 2;
  chainId: string;
  blockHash: string;
  prevBlockHash: string;
  bodyHash: string;
  sequencerPubkey: string;
  sequencerSignature: string;
  txCount: number;
  timestampMs: string;
  txIds: string[];
}

export interface TransactionDocument {
  id: string;
  txId: string;
  blockHeight: string;
  blockHeightKey: string;
  txIndex: number;
  txOrderKey: string;
  version: 1 | 2;
  chainId: string;
  txType: string;
  inputCount: number;
  outputCount: number;
  rawTxHex: string;
}

export interface TxInputDocument {
  id: string;
  txId: string;
  blockHeight: string;
  txIndex: number;
  inputIndex: number;
  prevTxId: string;
  prevOutputIndex: number;
  pubkey: string;
  signature: string;
}

export interface TxOutputDocument {
  id: string;
  txId: string;
  blockHeight: string;
  txIndex: number;
  outputIndex: number;
  amount: string;
  ownerPubkeyHash: string;
  lockType: number;
  assetId?: string;
}

export interface AssetDocument {
  id: string;
  assetId: string;
  createdInTxId: string;
  createdInBlockHeight: string;
  createdInBlockHeightKey: string;
}

export interface PublishedBlockDocuments {
  block: BlockDocument;
  transactions: TransactionDocument[];
  txInputs: TxInputDocument[];
  txOutputs: TxOutputDocument[];
  assets: AssetDocument[];
}

export interface PublishedTransactionProof {
  block: BlockDocument;
  transaction: TransactionDocument;
}
