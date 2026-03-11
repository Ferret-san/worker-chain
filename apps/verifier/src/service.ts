import {
  computeTxId,
  encodeSignedTransaction,
  makeEmptyReplayState,
  outPointKey,
  toHex,
  validateAndApplyBlock,
  type ChainConfig,
  type ReplayState,
} from "@worker-chain/core";
import type { PublicChainReader } from "@worker-chain/publisher";
import { Pool } from "pg";

interface SqlPool {
  query: <T = any>(
    text: string,
    values?: readonly unknown[],
  ) => Promise<{ rows: T[]; rowCount: number | null }>;
  connect: () => Promise<SqlPoolClient>;
  end: () => Promise<void>;
}

interface SqlPoolClient {
  query: <T = any>(
    text: string,
    values?: readonly unknown[],
  ) => Promise<{ rows: T[]; rowCount: number | null }>;
  release: () => void;
}

function asBigInt(value: string | bigint | number): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

function bytes(value: Buffer): Uint8Array {
  return new Uint8Array(value);
}

async function applyBalanceDelta(
  client: SqlPoolClient,
  ownerPubkeyHash: Uint8Array,
  delta: bigint,
): Promise<void> {
  if (delta >= 0n) {
    await client.query(
      `
        insert into indexer.balances (owner_pubkey_hash, balance)
        values ($1, $2)
        on conflict (owner_pubkey_hash)
        do update set balance = indexer.balances.balance + excluded.balance, updated_at = now()
      `,
      [Buffer.from(ownerPubkeyHash), delta.toString()],
    );
    return;
  }
  await client.query(
    `
      update indexer.balances
      set balance = balance + $2, updated_at = now()
      where owner_pubkey_hash = $1
    `,
    [Buffer.from(ownerPubkeyHash), delta.toString()],
  );
}

async function applyAssetBalanceDelta(
  client: SqlPoolClient,
  ownerPubkeyHash: Uint8Array,
  assetId: Uint8Array,
  delta: bigint,
): Promise<void> {
  if (delta >= 0n) {
    await client.query(
      `
        insert into indexer.asset_balances (owner_pubkey_hash, asset_id, balance)
        values ($1, $2, $3)
        on conflict (owner_pubkey_hash, asset_id)
        do update set balance = indexer.asset_balances.balance + excluded.balance, updated_at = now()
      `,
      [Buffer.from(ownerPubkeyHash), Buffer.from(assetId), delta.toString()],
    );
    return;
  }
  await client.query(
    `
      update indexer.asset_balances
      set balance = balance + $3, updated_at = now()
      where owner_pubkey_hash = $1 and asset_id = $2
    `,
    [Buffer.from(ownerPubkeyHash), Buffer.from(assetId), delta.toString()],
  );
}

async function setAssetSupply(client: SqlPoolClient, assetId: Uint8Array, supply: bigint): Promise<void> {
  await client.query(
    `
      insert into indexer.asset_supplies (asset_id, circulating_supply)
      values ($1, $2)
      on conflict (asset_id)
      do update set circulating_supply = excluded.circulating_supply, updated_at = now()
    `,
    [Buffer.from(assetId), supply.toString()],
  );
}

export class VerifierService {
  private readonly verifierPool: SqlPool;

  private timer: NodeJS.Timeout | undefined;

  private running = false;

  private verifying = false;

  private state: ReplayState;

  public constructor(
    private readonly publicChain: PublicChainReader,
    verifierConnectionStringOrPool: string | SqlPool,
    private readonly config: ChainConfig,
    initialState: ReplayState,
    private readonly verifyIntervalMs: number,
  ) {
    this.verifierPool =
      typeof verifierConnectionStringOrPool === "string"
        ? new Pool({ connectionString: verifierConnectionStringOrPool })
        : verifierConnectionStringOrPool;
    this.state = initialState;
  }

  public async initialize(): Promise<void> {
    await this.publicChain.ensureSchema();
    this.state = await this.loadStateFromVerifierDb();
  }

  public start(): void {
    this.running = true;
    void this.runVerifyLoop();
    this.timer = setInterval(() => {
      void this.runVerifyLoop();
    }, this.verifyIntervalMs);
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
    }
    await this.verifierPool.end();
  }

  private async runVerifyLoop(): Promise<void> {
    if (!this.running || this.verifying) {
      return;
    }
    this.verifying = true;
    try {
      await this.catchUpAvailable();
    } catch (error) {
      console.error(error);
    } finally {
      this.verifying = false;
    }
  }

  public async rebuildFromScratch(): Promise<void> {
    const client = await this.verifierPool.connect();
    try {
      await client.query("begin");
      await client.query(`
        truncate table
          indexer.tx_inputs,
          indexer.tx_outputs,
          indexer.transactions,
          indexer.blocks,
          indexer.assets,
          indexer.utxo_set,
          indexer.balances,
          indexer.asset_balances,
          indexer.asset_supplies,
          indexer.verified_blocks,
          indexer.replay_alerts
        restart identity
      `);
      await client.query(
        `
          update indexer.sync_checkpoint
          set last_verified_height = -1,
              last_verified_block_hash = null,
              updated_at = now()
          where checkpoint_name = 'main'
        `,
      );
      await client.query("commit");
      this.state = makeEmptyReplayState();
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  public async catchUpAvailable(): Promise<number> {
    let count = 0;
    while (await this.catchUpNext()) {
      count += 1;
    }
    return count;
  }

  public async catchUpNext(): Promise<boolean> {
    const nextHeight = this.state.height + 1n;
    const block = await this.publicChain.getBlockByHeight(nextHeight);
    if (!block) {
      return false;
    }

    const validation = validateAndApplyBlock(block, this.state, {
      ...this.config,
      nowMs: BigInt(Date.now()),
    });
    if (!validation.ok) {
      await this.verifierPool.query(
        `
          insert into indexer.replay_alerts (block_height, block_hash, reason_code, detail)
          values ($1, $2, $3, $4::jsonb)
        `,
        [
          nextHeight.toString(),
          Buffer.from(block.blockHash),
          validation.error.code,
          JSON.stringify({ message: validation.error.message }),
        ],
      );
      return false;
    }

    const client = await this.verifierPool.connect();
    try {
      await client.query("begin");
      await client.query(
        `
          insert into indexer.blocks (
            height, version, chain_id, block_hash, prev_block_hash, body_hash,
            sequencer_pubkey, sequencer_signature, tx_count, timestamp_ms
          ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
          on conflict (height) do nothing
        `,
        [
          block.header.height.toString(),
          block.header.version,
          block.header.chainId,
          Buffer.from(block.blockHash),
          Buffer.from(block.header.prevBlockHash),
          Buffer.from(block.header.bodyHash),
          Buffer.from(block.header.sequencerPubkey),
          Buffer.from(block.sequencerSignature),
          block.header.txCount,
          block.header.timestampMs.toString(),
        ],
      );

      for (let txIndex = 0; txIndex < block.txs.length; txIndex += 1) {
        const tx = block.txs[txIndex]!;
        const txId = computeTxId(tx);
        await client.query(
          `
            insert into indexer.transactions (
              tx_id, block_height, tx_index, version, chain_id, tx_type,
              input_count, output_count, raw_tx
            ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            on conflict (tx_id) do nothing
          `,
          [
            Buffer.from(txId),
            block.header.height.toString(),
            txIndex,
            tx.version,
            tx.chainId,
            tx.txType,
            tx.inputs.length,
            tx.outputs.length,
            Buffer.from(encodeSignedTransaction(tx)),
          ],
        );

        if (tx.txType !== "genesis") {
          for (let inputIndex = 0; inputIndex < tx.inputs.length; inputIndex += 1) {
            const input = tx.inputs[inputIndex]!;
            const witness = tx.witnesses[inputIndex]!;
            const spent = this.state.utxos.get(outPointKey(input));
            if (spent) {
              if (spent.assetId) {
                await applyAssetBalanceDelta(client, spent.ownerPubkeyHash, spent.assetId, -spent.amount);
              } else {
                await applyBalanceDelta(client, spent.ownerPubkeyHash, -spent.amount);
              }
            }
            await client.query("delete from indexer.utxo_set where tx_id = $1 and output_index = $2", [
              Buffer.from(input.txId),
              input.outputIndex,
            ]);
            await client.query(
              `
                insert into indexer.tx_inputs (
                  tx_id, input_index, prev_tx_id, prev_output_index, pubkey, signature
                ) values ($1,$2,$3,$4,$5,$6)
                on conflict (tx_id, input_index) do nothing
              `,
              [
                Buffer.from(txId),
                inputIndex,
                Buffer.from(input.txId),
                input.outputIndex,
                Buffer.from(witness.pubkey),
                Buffer.from(witness.signature),
              ],
            );
          }
        }

        for (let outputIndex = 0; outputIndex < tx.outputs.length; outputIndex += 1) {
          const output = tx.outputs[outputIndex]!;
          await client.query(
            `
              insert into indexer.tx_outputs (
                tx_id, output_index, amount, owner_pubkey_hash, lock_type, asset_id
              ) values ($1,$2,$3,$4,$5,$6)
              on conflict (tx_id, output_index) do nothing
            `,
            [
              Buffer.from(txId),
              outputIndex,
              output.amount.toString(),
              Buffer.from(output.ownerPubkeyHash),
              output.lockType,
              output.assetId ? Buffer.from(output.assetId) : null,
            ],
          );
          await client.query(
            `
              insert into indexer.utxo_set (
                tx_id, output_index, amount, owner_pubkey_hash, created_in_block_height, asset_id
              ) values ($1,$2,$3,$4,$5,$6)
              on conflict (tx_id, output_index) do nothing
            `,
            [
              Buffer.from(txId),
              outputIndex,
              output.amount.toString(),
              Buffer.from(output.ownerPubkeyHash),
              block.header.height.toString(),
              output.assetId ? Buffer.from(output.assetId) : null,
            ],
          );
          if (output.assetId) {
            await applyAssetBalanceDelta(client, output.ownerPubkeyHash, output.assetId, output.amount);
          } else {
            await applyBalanceDelta(client, output.ownerPubkeyHash, output.amount);
          }
        }

        if (tx.version === 2 && tx.txType === "asset_create") {
          await client.query(
            `
              insert into indexer.assets (asset_id, created_in_tx_id, created_in_block_height)
              values ($1, $2, $3)
              on conflict (asset_id) do nothing
            `,
            [
              Buffer.from(tx.outputs[0]!.assetId!),
              Buffer.from(txId),
              block.header.height.toString(),
            ],
          );
        }
      }

      for (const asset of validation.value.assets.values()) {
        await client.query(
          `
            insert into indexer.assets (asset_id, created_in_tx_id, created_in_block_height)
            values ($1, $2, $3)
            on conflict (asset_id) do nothing
          `,
          [
            Buffer.from(asset.assetId),
            Buffer.from(asset.createdInTxId),
            asset.createdInBlockHeight.toString(),
          ],
        );
      }

      for (const [assetKey, supply] of validation.value.assetSupplies.entries()) {
        await setAssetSupply(client, Buffer.from(assetKey, "hex"), supply);
      }

      await client.query(
        `
          insert into indexer.verified_blocks (height, block_hash, tx_count)
          values ($1, $2, $3)
          on conflict (height) do nothing
        `,
        [block.header.height.toString(), Buffer.from(block.blockHash), block.header.txCount],
      );
      await client.query(
        `
          update indexer.sync_checkpoint
          set last_verified_height = $2,
              last_verified_block_hash = $3,
              updated_at = now()
          where checkpoint_name = $1
        `,
        ["main", block.header.height.toString(), Buffer.from(block.blockHash)],
      );
      await client.query("commit");
      this.state = validation.value;
      return true;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async loadStateFromVerifierDb(): Promise<ReplayState> {
    const checkpoint = await this.verifierPool.query<{
      last_verified_height: string | bigint | number;
      last_verified_block_hash: Buffer | null;
    }>(
      `
        select last_verified_height, last_verified_block_hash
        from indexer.sync_checkpoint
        where checkpoint_name = 'main'
      `,
    );
    const row = checkpoint.rows[0];
    if (!row || BigInt(row.last_verified_height) < 0n) {
      return makeEmptyReplayState();
    }
    const utxos = await this.verifierPool.query<{
      tx_id: Buffer;
      output_index: number;
      amount: string | bigint | number;
      owner_pubkey_hash: Buffer;
      created_in_block_height: string | bigint | number;
      asset_id: Buffer | null;
    }>(
      `
        select tx_id, output_index, amount, owner_pubkey_hash, created_in_block_height, asset_id
        from indexer.utxo_set
      `,
    );
    const assets = await this.verifierPool.query<{
      asset_id: Buffer;
      created_in_tx_id: Buffer;
      created_in_block_height: string | bigint | number;
    }>(
      `
        select asset_id, created_in_tx_id, created_in_block_height
        from indexer.assets
      `,
    );
    const assetSupplies = await this.verifierPool.query<{
      asset_id: Buffer;
      circulating_supply: string | bigint | number;
    }>(
      `
        select asset_id, circulating_supply
        from indexer.asset_supplies
      `,
    );
    const tipBlock = await this.verifierPool.query<{ timestamp_ms: string | bigint | number }>(
      "select timestamp_ms from indexer.blocks where height = $1",
      [BigInt(row.last_verified_height).toString()],
    );
    const state = makeEmptyReplayState();
    state.height = BigInt(row.last_verified_height);
    state.tipBlockHash = bytes(row.last_verified_block_hash ?? Buffer.alloc(32));
    state.lastTimestampMs = tipBlock.rows[0] ? BigInt(tipBlock.rows[0].timestamp_ms) : -1n;
    for (const utxo of utxos.rows) {
      const record = {
        outPoint: { txId: bytes(utxo.tx_id), outputIndex: utxo.output_index },
        amount: asBigInt(utxo.amount),
        ownerPubkeyHash: bytes(utxo.owner_pubkey_hash),
        createdInBlockHeight: asBigInt(utxo.created_in_block_height),
        ...(utxo.asset_id ? { assetId: bytes(utxo.asset_id) } : {}),
      };
      state.utxos.set(outPointKey(record.outPoint), record);
    }
    for (const asset of assets.rows) {
      state.assets.set(toHex(bytes(asset.asset_id)), {
        assetId: bytes(asset.asset_id),
        createdInTxId: bytes(asset.created_in_tx_id),
        createdInBlockHeight: asBigInt(asset.created_in_block_height),
      });
    }
    for (const supply of assetSupplies.rows) {
      state.assetSupplies.set(toHex(bytes(supply.asset_id)), asBigInt(supply.circulating_supply));
    }
    return state;
  }
}
