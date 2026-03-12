import { createClient, type OnChainDBClient } from "@onchaindb/sdk";
import type { Block } from "@worker-chain/core";

import { blockFromPublicDocuments, blockToPublicDocuments } from "./documents.js";
import type { OnchainDbConnectionConfig } from "./config.js";
import type {
  AssetDocument,
  BlockDocument,
  PublishedTransactionProof,
  PublicChainStore,
  TransactionDocument,
  TxInputDocument,
  TxOutputDocument,
} from "./types.js";

type CollectionDocument = BlockDocument | TransactionDocument | TxInputDocument | TxOutputDocument | AssetDocument;

const COLLECTION_INDEXES: ReadonlyArray<{
  collection: string;
  indexes: ReadonlyArray<{
    name: string;
    field_name: string;
    index_type: "hash" | "btree";
    unique?: boolean;
  }>;
}> = [
  {
    collection: "blocks",
    indexes: [
      { name: "idx_blocks_id", field_name: "id", index_type: "hash", unique: true },
      { name: "idx_blocks_height", field_name: "height", index_type: "hash", unique: true },
      { name: "idx_blocks_height_key", field_name: "heightKey", index_type: "btree" },
      { name: "idx_blocks_hash", field_name: "blockHash", index_type: "hash", unique: true },
    ],
  },
  {
    collection: "transactions",
    indexes: [
      { name: "idx_transactions_id", field_name: "id", index_type: "hash", unique: true },
      { name: "idx_transactions_tx_id", field_name: "txId", index_type: "hash", unique: true },
      { name: "idx_transactions_block_height", field_name: "blockHeight", index_type: "hash" },
      { name: "idx_transactions_order", field_name: "txOrderKey", index_type: "btree" },
    ],
  },
  {
    collection: "tx_inputs",
    indexes: [
      { name: "idx_tx_inputs_id", field_name: "id", index_type: "hash", unique: true },
      { name: "idx_tx_inputs_tx_id", field_name: "txId", index_type: "hash" },
      { name: "idx_tx_inputs_prev_tx_id", field_name: "prevTxId", index_type: "hash" },
    ],
  },
  {
    collection: "tx_outputs",
    indexes: [
      { name: "idx_tx_outputs_id", field_name: "id", index_type: "hash", unique: true },
      { name: "idx_tx_outputs_tx_id", field_name: "txId", index_type: "hash" },
      { name: "idx_tx_outputs_owner", field_name: "ownerPubkeyHash", index_type: "hash" },
      { name: "idx_tx_outputs_asset", field_name: "assetId", index_type: "hash" },
    ],
  },
  {
    collection: "assets",
    indexes: [
      { name: "idx_assets_id", field_name: "id", index_type: "hash", unique: true },
      { name: "idx_assets_asset_id", field_name: "assetId", index_type: "hash", unique: true },
      { name: "idx_assets_height", field_name: "createdInBlockHeightKey", index_type: "btree" },
    ],
  },
];

function omitMetadata<T extends CollectionDocument>(document: T): T {
  const { createdAt: _createdAt, updatedAt: _updatedAt, deletedAt: _deletedAt, ...rest } = document as T & {
    createdAt?: string;
    updatedAt?: string;
    deletedAt?: string | null;
  };
  return rest as T;
}

function isAlreadyExistsError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return ["already exists", "duplicate", "conflict", "409"].some((pattern) =>
    error.message.toLowerCase().includes(pattern),
  );
}

export class OnchainDbPublicChainStore implements PublicChainStore {
  private readonly client: OnChainDBClient;

  private schemaEnsured = false;

  public constructor(private readonly config: OnchainDbConnectionConfig, client?: OnChainDBClient) {
    this.client =
      client ??
      createClient({
        endpoint: config.endpoint,
        appId: config.appId,
        ...(config.appKey ? { appKey: config.appKey } : {}),
        ...(config.userKey ? { userKey: config.userKey } : {}),
        timeout: config.timeout,
      });
  }

  public async ensureSchema(): Promise<void> {
    if (this.schemaEnsured) {
      return;
    }
    const database = this.client.database(this.config.appId);
    for (const collection of COLLECTION_INDEXES) {
      for (const index of collection.indexes) {
        try {
          await database.createIndex({
            name: index.name,
            collection: collection.collection,
            field_name: index.field_name,
            index_type: index.index_type,
            ...(index.unique ? { options: { unique: true } } : {}),
          });
        } catch (error) {
          if (!isAlreadyExistsError(error)) {
            throw error;
          }
        }
      }
    }
    this.schemaEnsured = true;
  }

  public async publishBlock(block: Block): Promise<void> {
    await this.ensureSchema();
    const documents = blockToPublicDocuments(block);
    await this.ensureDocument("blocks", documents.block.id, documents.block);
    for (const transaction of documents.transactions) {
      await this.ensureDocument("transactions", transaction.id, transaction);
    }
    for (const input of documents.txInputs) {
      await this.ensureDocument("tx_inputs", input.id, input);
    }
    for (const output of documents.txOutputs) {
      await this.ensureDocument("tx_outputs", output.id, output);
    }
    for (const asset of documents.assets) {
      await this.ensureDocument("assets", asset.id, asset);
    }
  }

  public async getBlockByHeight(height: bigint): Promise<Block | null> {
    await this.ensureSchema();
    const blockDocument = await this.client
      .queryBuilder()
      .collection("blocks")
      .whereField("height")
      .equals(height.toString())
      .selectAll()
      .executeUnique<BlockDocument>();
    if (!blockDocument) {
      return null;
    }
    const transactions = await this.client
      .queryBuilder()
      .collection("transactions")
      .whereField("blockHeight")
      .equals(height.toString())
      .orderBy("txIndex", "ASC")
      .selectAll()
      .execute<TransactionDocument>();
    return blockFromPublicDocuments(
      omitMetadata(blockDocument),
      transactions.records.map((document: TransactionDocument) => omitMetadata(document)),
    );
  }

  public async getPublishedTransactionByTxId(txId: string): Promise<PublishedTransactionProof | null> {
    await this.ensureSchema();
    const transaction = await this.client
      .queryBuilder()
      .collection("transactions")
      .whereField("txId")
      .equals(txId)
      .selectAll()
      .executeUnique<TransactionDocument>();
    if (!transaction) {
      return null;
    }
    const block = await this.client
      .queryBuilder()
      .collection("blocks")
      .whereField("height")
      .equals(transaction.blockHeight)
      .selectAll()
      .executeUnique<BlockDocument>();
    if (!block) {
      throw new Error(`missing published block for transaction ${txId}`);
    }
    return {
      block: omitMetadata(block),
      transaction: omitMetadata(transaction),
    };
  }

  private async ensureDocument<T extends CollectionDocument>(collection: string, id: string, document: T): Promise<void> {
    const existing = await this.client
      .queryBuilder()
      .collection(collection)
      .whereField("id")
      .equals(id)
      .selectAll()
      .executeUnique<T>();
    if (existing) {
      const actual = omitMetadata(existing);
      if (JSON.stringify(actual) !== JSON.stringify(document)) {
        throw new Error(`${collection}:${id} already exists with different canonical contents`);
      }
      return;
    }
    await this.client.store({ collection, data: [document] }, undefined, true);
  }
}

export function createOnchainDbPublicChainStore(config: OnchainDbConnectionConfig): OnchainDbPublicChainStore {
  return new OnchainDbPublicChainStore(config);
}
