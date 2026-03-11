import {
  applyTransaction,
  computeTxId,
  decodeSignedTransaction,
  fromHex,
  isSupplyChangingTransaction,
  makeEmptyReplayState,
  mapView,
  outPointKey,
  toHex,
  validateAndApplyBlock,
  validateTransactionAgainstState,
  validateTransactionSyntax,
  verifyTransactionSignatures,
  type Block,
  type ChainConfig,
  type ReplayState,
  type SignedTransaction,
} from "@worker-chain/core";
import type { PublicChainStore } from "@worker-chain/publisher";

import { buildBlock } from "./block.js";
import type { DurableObjectStorageLike } from "./runtime-types.js";
import {
  SNAPSHOT_KEY,
  createEmptySequencerSnapshot,
  deserializeBlockRecord,
  deserializeReplayState,
  serializeBlockRecord,
  serializeReplayState,
  type SequencerSnapshot,
  type StoredMempoolEntry,
} from "./snapshot.js";

export interface SequencerStatus {
  height: string;
  tipBlockHash: string;
  mempoolSize: number;
  blockCount: number;
  lastPublishedHeight: string;
  lastPublishedBlockHash?: string;
}

export interface SequencerSubmissionResult {
  ok: true;
  txIdHex: string;
}

export interface SequencerRejectionResult {
  ok: false;
  code: string;
  message: string;
}

export interface BootstrapResult {
  ok: true;
  blockHashHex: string;
  alreadyBootstrapped: boolean;
}

function cloneReplayState(state: ReplayState): ReplayState {
  return {
    height: state.height,
    tipBlockHash: state.tipBlockHash,
    utxos: new Map(state.utxos),
    assets: new Map(state.assets),
    assetSupplies: new Map(state.assetSupplies),
    ...(state.lastTimestampMs !== undefined ? { lastTimestampMs: state.lastTimestampMs } : {}),
  };
}

export class SequencerDurableObjectController {
  private initialized = false;

  private snapshot: SequencerSnapshot = createEmptySequencerSnapshot();

  private state: ReplayState = makeEmptyReplayState();

  private readonly canonicalTxIds = new Set<string>();

  public constructor(
    private readonly storage: DurableObjectStorageLike,
    private readonly chainConfig: ChainConfig,
    private readonly sequencerPrivateKey: Uint8Array,
    private readonly publicChainStore: PublicChainStore,
    private readonly blockIntervalMs: number,
    private readonly publicationRetryMs: number,
  ) {}

  public async getStatus(): Promise<SequencerStatus> {
    await this.ensureInitialized();
    return {
      height: this.state.height.toString(),
      tipBlockHash: toHex(this.state.tipBlockHash),
      mempoolSize: this.snapshot.mempool.length,
      blockCount: this.snapshot.blocks.length,
      lastPublishedHeight: this.snapshot.publication.lastPublishedHeight,
      ...(this.snapshot.publication.lastPublishedBlockHash
        ? { lastPublishedBlockHash: this.snapshot.publication.lastPublishedBlockHash }
        : {}),
    };
  }

  public async submitRawTransaction(
    rawTxHex: string,
    options: { allowAdmin?: boolean } = {},
  ): Promise<SequencerSubmissionResult | SequencerRejectionResult> {
    await this.ensureInitialized();

    let tx: SignedTransaction;
    try {
      tx = decodeSignedTransaction(fromHex(rawTxHex));
    } catch (error) {
      return {
        ok: false,
        code: "ERR_MALFORMED_TX",
        message: error instanceof Error ? error.message : "malformed transaction bytes",
      };
    }

    if (tx.txType === "genesis") {
      return {
        ok: false,
        code: "ERR_BAD_GENESIS",
        message: "genesis transactions are only accepted through admin bootstrap",
      };
    }
    if (this.chainConfig.version === 2 && isSupplyChangingTransaction(tx) && !options.allowAdmin) {
      return {
        ok: false,
        code: "ERR_ADMIN_ONLY",
        message: `${tx.txType} transactions require admin submission`,
      };
    }

    const syntax = validateTransactionSyntax(tx, { ...this.chainConfig, nowMs: BigInt(Date.now()) });
    if (!syntax.ok) {
      return { ok: false, code: syntax.error.code, message: syntax.error.message };
    }
    if (!verifyTransactionSignatures(tx)) {
      return {
        ok: false,
        code: "ERR_BAD_SIGNATURE",
        message: "one or more input signatures are invalid",
      };
    }

    const txIdHex = toHex(syntax.value);
    if (this.canonicalTxIds.has(txIdHex)) {
      return { ok: false, code: "ERR_DUP_TX_ID", message: "transaction already exists in chain" };
    }
    if (this.snapshot.mempool.some((entry) => entry.txIdHex === txIdHex)) {
      return { ok: false, code: "ERR_DUP_TX_ID", message: "transaction already exists in mempool" };
    }

    this.snapshot.mempool.push({ txIdHex, rawTxHex, receivedAtMs: Date.now() });
    await this.persistSnapshot();

    if (this.blockIntervalMs === 0) {
      await this.runWorkSafely();
    } else {
      await this.scheduleAlarm(this.blockIntervalMs);
    }

    return { ok: true, txIdHex };
  }

  public async bootstrapGenesis(block: Block): Promise<BootstrapResult> {
    await this.ensureInitialized();

    if (this.chainConfig.version !== 1) {
      throw new Error("genesis bootstrap is only valid for CHAIN_VERSION=1");
    }

    if (this.state.height >= 0n) {
      const existing = deserializeBlockRecord(this.snapshot.blocks[0]!);
      if (toHex(existing.blockHash) !== toHex(block.blockHash)) {
        throw new Error("chain is already initialized with a different genesis block");
      }
      return {
        ok: true,
        blockHashHex: toHex(existing.blockHash),
        alreadyBootstrapped: true,
      };
    }

    const validation = validateAndApplyBlock(block, makeEmptyReplayState(), {
      ...this.chainConfig,
      nowMs: block.header.timestampMs,
    });
    if (!validation.ok) {
      throw new Error(`${validation.error.code} ${validation.error.message}`);
    }

    this.snapshot.blocks.push(serializeBlockRecord(block));
    this.state = validation.value;
    for (const tx of block.txs) {
      this.canonicalTxIds.add(toHex(computeTxId(tx)));
    }
    await this.persistSnapshot();
    await this.runWorkSafely();

    return {
      ok: true,
      blockHashHex: toHex(block.blockHash),
      alreadyBootstrapped: false,
    };
  }

  public async handleAlarm(): Promise<void> {
    await this.ensureInitialized();
    await this.runWorkSafely();
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    const stored = await this.storage.get<SequencerSnapshot>(SNAPSHOT_KEY);
    this.snapshot = stored ?? createEmptySequencerSnapshot();
    this.state = deserializeReplayState(this.snapshot.replayState);
    this.canonicalTxIds.clear();
    for (const storedBlock of this.snapshot.blocks) {
      const block = deserializeBlockRecord(storedBlock);
      for (const tx of block.txs) {
        const syntax = validateTransactionSyntax(tx, this.chainConfig);
        if (syntax.ok) {
          this.canonicalTxIds.add(toHex(syntax.value));
        }
      }
    }
    this.initialized = true;
  }

  private async persistSnapshot(): Promise<void> {
    this.snapshot.replayState = serializeReplayState(this.state);
    await this.storage.put(SNAPSHOT_KEY, this.snapshot);
  }

  private async runWorkSafely(): Promise<void> {
    try {
      await this.processWork();
    } catch (error) {
      console.error(error);
      await this.scheduleAlarm(this.publicationRetryMs);
    }
  }

  private async processWork(): Promise<void> {
    while (await this.buildSingleBlock()) {
      // Drain all pending transactions into canonical blocks before publication.
    }

    await this.publishAvailable();

    if (this.snapshot.mempool.length > 0) {
      await this.scheduleAlarm(this.blockIntervalMs === 0 ? 0 : this.blockIntervalMs);
      return;
    }
    if (this.hasPublicationBacklog()) {
      await this.scheduleAlarm(this.publicationRetryMs);
      return;
    }
    await this.storage.deleteAlarm();
  }

  private async buildSingleBlock(): Promise<boolean> {
    if (this.snapshot.mempool.length === 0) {
      return false;
    }

    const nextState = cloneReplayState(this.state);
    const spentKeys = new Set<string>();
    const selectedEntries: StoredMempoolEntry[] = [];
    const selectedTransactions: SignedTransaction[] = [];
    const orderedEntries = [...this.snapshot.mempool].sort((left, right) => {
      if (left.receivedAtMs !== right.receivedAtMs) {
        return left.receivedAtMs - right.receivedAtMs;
      }
      return left.txIdHex.localeCompare(right.txIdHex);
    });

    for (const entry of orderedEntries) {
      let tx: SignedTransaction;
      try {
        tx = decodeSignedTransaction(fromHex(entry.rawTxHex));
      } catch {
        continue;
      }

      const syntax = validateTransactionSyntax(tx, { ...this.chainConfig, nowMs: BigInt(Date.now()) });
      if (!syntax.ok || tx.txType === "genesis") {
        continue;
      }

      const spentConflict = tx.inputs.find((input) => {
        const key = outPointKey(input);
        return !nextState.utxos.has(key) && spentKeys.has(key);
      });
      if (spentConflict) {
        continue;
      }

      const validation = validateTransactionAgainstState(
        tx,
        mapView(nextState.utxos),
        { ...this.chainConfig, nowMs: BigInt(Date.now()) },
        nextState,
      );
      if (!validation.ok) {
        continue;
      }

      const applied = applyTransaction(
        tx,
        nextState.utxos,
        nextState.height + 1n,
        this.chainConfig,
        nextState,
      );
      if (!applied.ok) {
        continue;
      }

      for (const input of tx.inputs) {
        spentKeys.add(outPointKey(input));
      }
      selectedEntries.push(entry);
      selectedTransactions.push(tx);
    }

    this.snapshot.mempool = [];
    if (selectedTransactions.length === 0) {
      await this.persistSnapshot();
      return false;
    }

    const block = buildBlock(selectedTransactions, this.state, this.chainConfig, this.sequencerPrivateKey);
    this.snapshot.blocks.push(serializeBlockRecord(block));
    this.state = {
      height: block.header.height,
      tipBlockHash: block.blockHash,
      utxos: nextState.utxos,
      assets: nextState.assets,
      assetSupplies: nextState.assetSupplies,
      lastTimestampMs: block.header.timestampMs,
    };
    for (const entry of selectedEntries) {
      this.canonicalTxIds.add(entry.txIdHex);
    }
    await this.persistSnapshot();
    return true;
  }

  private async publishAvailable(): Promise<void> {
    await this.publicChainStore.ensureSchema();
    while (true) {
      const nextHeight = BigInt(this.snapshot.publication.lastPublishedHeight) + 1n;
      const storedBlock = this.snapshot.blocks.find((block) => block.header.height === nextHeight.toString());
      if (!storedBlock) {
        return;
      }
      const block = deserializeBlockRecord(storedBlock);
      await this.publicChainStore.publishBlock(block);
      this.snapshot.publication = {
        lastPublishedHeight: nextHeight.toString(),
        lastPublishedBlockHash: toHex(block.blockHash),
      };
      await this.persistSnapshot();
    }
  }

  private hasPublicationBacklog(): boolean {
    const lastBlock = this.snapshot.blocks[this.snapshot.blocks.length - 1];
    if (!lastBlock) {
      return false;
    }
    return BigInt(lastBlock.header.height) > BigInt(this.snapshot.publication.lastPublishedHeight);
  }

  private async scheduleAlarm(delayMs: number): Promise<void> {
    const target = Date.now() + Math.max(0, delayMs);
    const current = await this.storage.getAlarm();
    if (current === null || current > target) {
      await this.storage.setAlarm(target);
    }
  }
}
