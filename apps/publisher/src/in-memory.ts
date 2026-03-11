import type { Block } from "@worker-chain/core";

import { blockFromPublicDocuments, blockToPublicDocuments } from "./documents.js";
import type {
  AssetDocument,
  BlockDocument,
  PublicChainStore,
  TransactionDocument,
  TxInputDocument,
  TxOutputDocument,
} from "./types.js";

function assertSameDocument<T extends object>(label: string, actual: T, expected: T): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} already exists with different canonical contents`);
  }
}

export class InMemoryPublicChainStore implements PublicChainStore {
  private readonly blocks = new Map<string, BlockDocument>();

  private readonly transactions = new Map<string, TransactionDocument>();

  private readonly txInputs = new Map<string, TxInputDocument>();

  private readonly txOutputs = new Map<string, TxOutputDocument>();

  private readonly assets = new Map<string, AssetDocument>();

  public async ensureSchema(): Promise<void> {
    return Promise.resolve();
  }

  public async publishBlock(block: Block): Promise<void> {
    const documents = blockToPublicDocuments(block);
    this.upsertDocument(this.blocks, documents.block.id, documents.block, `block ${documents.block.height}`);
    for (const transaction of documents.transactions) {
      this.upsertDocument(this.transactions, transaction.id, transaction, `transaction ${transaction.txId}`);
    }
    for (const input of documents.txInputs) {
      this.upsertDocument(this.txInputs, input.id, input, `tx input ${input.id}`);
    }
    for (const output of documents.txOutputs) {
      this.upsertDocument(this.txOutputs, output.id, output, `tx output ${output.id}`);
    }
    for (const asset of documents.assets) {
      this.upsertDocument(this.assets, asset.id, asset, `asset ${asset.assetId}`);
    }
  }

  public async getBlockByHeight(height: bigint): Promise<Block | null> {
    const blockDocument = this.blocks.get(`block:${height.toString()}`);
    if (!blockDocument) {
      return null;
    }
    const transactionDocuments = [...this.transactions.values()]
      .filter((document) => document.blockHeight === height.toString())
      .sort((left, right) => left.txIndex - right.txIndex);
    return blockFromPublicDocuments(blockDocument, transactionDocuments);
  }

  private upsertDocument<T extends object>(
    map: Map<string, T>,
    id: string,
    document: T,
    label: string,
  ): void {
    const existing = map.get(id);
    if (existing) {
      assertSameDocument(label, existing, document);
      return;
    }
    map.set(id, document);
  }
}
