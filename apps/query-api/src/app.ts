import Fastify from "fastify";
import { z } from "zod";

interface QueryPool {
  query: <T = any>(
    text: string,
    values?: readonly unknown[],
  ) => Promise<{ rows: T[]; rowCount: number | null }>;
}

function hex(value: Buffer | Uint8Array | number[]): string {
  return Buffer.from(value).toString("hex");
}

export function buildQueryServer(pool: QueryPool) {
  const app = Fastify();

  const heightParams = z.object({
    height: z.string().regex(/^\d+$/u),
  });
  const hex32Params = z.object({
    txId: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    ownerPubkeyHash: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    assetId: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  });

  app.get("/v1/blocks/:height", async (request, reply) => {
    const params = heightParams.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ ok: false, error: params.error.message });
    }
    const block = await pool.query<{
      height: string | bigint | number;
      version: number;
      chain_id: string;
      block_hash: Buffer;
      prev_block_hash: Buffer;
      body_hash: Buffer;
      sequencer_pubkey: Buffer;
      sequencer_signature: Buffer;
      tx_count: number;
      timestamp_ms: string | bigint | number;
    }>(
      `
        select height, version, chain_id, block_hash, prev_block_hash, body_hash,
               sequencer_pubkey, sequencer_signature, tx_count, timestamp_ms
        from indexer.blocks
        where height = $1
      `,
      [params.data.height],
    );
    if (!block.rows[0]) {
      return reply.code(404).send({ ok: false, error: "block not found" });
    }
    const txRows = await pool.query<{
      tx_id: Buffer;
      tx_index: number;
      version: number;
      chain_id: string;
      tx_type: string;
      input_count: number;
      output_count: number;
      raw_tx: Buffer;
    }>(
      `
        select tx_id, tx_index, version, chain_id, tx_type, input_count, output_count, raw_tx
        from indexer.transactions
        where block_height = $1
        order by tx_index asc
      `,
      [params.data.height],
    );
    const txs = [];
    for (const tx of txRows.rows) {
      const inputs = await pool.query<{
        prev_tx_id: Buffer;
        prev_output_index: number;
        pubkey: Buffer;
        signature: Buffer;
      }>(
        `
          select prev_tx_id, prev_output_index, pubkey, signature
          from indexer.tx_inputs
          where tx_id = $1
          order by input_index asc
        `,
        [tx.tx_id],
      );
      const outputs = await pool.query<{
        output_index: number;
        amount: string | bigint | number;
        owner_pubkey_hash: Buffer;
        lock_type: number;
        asset_id: Buffer | null;
      }>(
        `
          select output_index, amount, owner_pubkey_hash, lock_type, asset_id
          from indexer.tx_outputs
          where tx_id = $1
          order by output_index asc
        `,
        [tx.tx_id],
      );
      txs.push({
        txId: hex(tx.tx_id),
        txIndex: tx.tx_index,
        version: tx.version,
        chainId: tx.chain_id,
        txType: tx.tx_type,
        rawTxHex: hex(tx.raw_tx),
        inputs: inputs.rows.map((input) => ({
          prevTxId: hex(input.prev_tx_id),
          prevOutputIndex: input.prev_output_index,
          pubkey: hex(input.pubkey),
          signature: hex(input.signature),
        })),
        outputs: outputs.rows.map((output) => ({
          outputIndex: output.output_index,
          amount: BigInt(output.amount).toString(),
          ownerPubkeyHash: hex(output.owner_pubkey_hash),
          lockType: output.lock_type,
          ...(output.asset_id ? { assetId: hex(output.asset_id) } : {}),
        })),
      });
    }
    return {
      ok: true,
      block: {
        height: BigInt(block.rows[0].height).toString(),
        version: block.rows[0].version,
        chainId: block.rows[0].chain_id,
        blockHash: hex(block.rows[0].block_hash),
        prevBlockHash: hex(block.rows[0].prev_block_hash),
        bodyHash: hex(block.rows[0].body_hash),
        sequencerPubkey: hex(block.rows[0].sequencer_pubkey),
        sequencerSignature: hex(block.rows[0].sequencer_signature),
        txCount: block.rows[0].tx_count,
        timestampMs: BigInt(block.rows[0].timestamp_ms).toString(),
        txs,
      },
    };
  });

  app.get("/v1/tx/:txId", async (request, reply) => {
    const params = hex32Params.safeParse(request.params);
    if (!params.success || !params.data.txId) {
      return reply.code(400).send({ ok: false, error: params.success ? "txId required" : params.error.message });
    }
    const txIdBuffer = Buffer.from(params.data.txId, "hex");
    const tx = await pool.query<{
      tx_id: Buffer;
      block_height: string | bigint | number;
      tx_index: number;
      version: number;
      chain_id: string;
      tx_type: string;
      input_count: number;
      output_count: number;
      raw_tx: Buffer;
    }>(
      `
        select tx_id, block_height, tx_index, version, chain_id, tx_type, input_count, output_count, raw_tx
        from indexer.transactions
        where tx_id = $1
      `,
      [txIdBuffer],
    );
    if (!tx.rows[0]) {
      return reply.code(404).send({ ok: false, error: "transaction not found" });
    }
    const inputs = await pool.query<{
      prev_tx_id: Buffer;
      prev_output_index: number;
      pubkey: Buffer;
      signature: Buffer;
    }>(
      `
        select prev_tx_id, prev_output_index, pubkey, signature
        from indexer.tx_inputs
        where tx_id = $1
        order by input_index asc
      `,
      [txIdBuffer],
    );
    const outputs = await pool.query<{
      output_index: number;
      amount: string | bigint | number;
      owner_pubkey_hash: Buffer;
      lock_type: number;
      asset_id: Buffer | null;
    }>(
      `
        select output_index, amount, owner_pubkey_hash, lock_type, asset_id
        from indexer.tx_outputs
        where tx_id = $1
        order by output_index asc
      `,
      [txIdBuffer],
    );
    return {
      ok: true,
      tx: {
        txId: hex(tx.rows[0].tx_id),
        blockHeight: BigInt(tx.rows[0].block_height).toString(),
        txIndex: tx.rows[0].tx_index,
        version: tx.rows[0].version,
        chainId: tx.rows[0].chain_id,
        txType: tx.rows[0].tx_type,
        rawTxHex: hex(tx.rows[0].raw_tx),
        inputs: inputs.rows.map((input) => ({
          prevTxId: hex(input.prev_tx_id),
          prevOutputIndex: input.prev_output_index,
          pubkey: hex(input.pubkey),
          signature: hex(input.signature),
        })),
        outputs: outputs.rows.map((output) => ({
          outputIndex: output.output_index,
          amount: BigInt(output.amount).toString(),
          ownerPubkeyHash: hex(output.owner_pubkey_hash),
          lockType: output.lock_type,
          ...(output.asset_id ? { assetId: hex(output.asset_id) } : {}),
        })),
      },
    };
  });

  app.get("/v1/owners/:ownerPubkeyHash/balance", async (request, reply) => {
    const params = hex32Params.safeParse(request.params);
    if (!params.success || !params.data.ownerPubkeyHash) {
      return reply.code(400).send({ ok: false, error: params.success ? "ownerPubkeyHash required" : params.error.message });
    }
    const row = await pool.query<{ balance: string | bigint | number }>(
      "select balance from indexer.balances where owner_pubkey_hash = $1",
      [Buffer.from(params.data.ownerPubkeyHash, "hex")],
    );
    return {
      ok: true,
      ownerPubkeyHash: params.data.ownerPubkeyHash,
      balance: BigInt(row.rows[0]?.balance ?? 0).toString(),
    };
  });

  app.get("/v1/owners/:ownerPubkeyHash/utxos", async (request, reply) => {
    const params = hex32Params.safeParse(request.params);
    if (!params.success || !params.data.ownerPubkeyHash) {
      return reply.code(400).send({ ok: false, error: params.success ? "ownerPubkeyHash required" : params.error.message });
    }
    const rows = await pool.query<{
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
        where owner_pubkey_hash = $1 and asset_id is null
        order by created_in_block_height asc, tx_id asc, output_index asc
      `,
      [Buffer.from(params.data.ownerPubkeyHash, "hex")],
    );
    return {
      ok: true,
      ownerPubkeyHash: params.data.ownerPubkeyHash,
      utxos: rows.rows.map((row) => ({
        txId: hex(row.tx_id),
        outputIndex: row.output_index,
        amount: BigInt(row.amount).toString(),
        ownerPubkeyHash: hex(row.owner_pubkey_hash),
        createdInBlockHeight: BigInt(row.created_in_block_height).toString(),
      })),
    };
  });

  app.get("/v2/assets/:assetId/supply", async (request, reply) => {
    const params = hex32Params.safeParse(request.params);
    if (!params.success || !params.data.assetId) {
      return reply.code(400).send({ ok: false, error: params.success ? "assetId required" : params.error.message });
    }
    const assetId = Buffer.from(params.data.assetId, "hex");
    const asset = await pool.query<{
      asset_id: Buffer;
      created_in_tx_id: Buffer;
      created_in_block_height: string | bigint | number;
    }>(
      `
        select asset_id, created_in_tx_id, created_in_block_height
        from indexer.assets
        where asset_id = $1
      `,
      [assetId],
    );
    if (!asset.rows[0]) {
      return reply.code(404).send({ ok: false, error: "asset not found" });
    }
    const supply = await pool.query<{ circulating_supply: string | bigint | number }>(
      "select circulating_supply from indexer.asset_supplies where asset_id = $1",
      [assetId],
    );
    return {
      ok: true,
      asset: {
        assetId: params.data.assetId,
        createdInTxId: hex(asset.rows[0].created_in_tx_id),
        createdInBlockHeight: BigInt(asset.rows[0].created_in_block_height).toString(),
        circulatingSupply: BigInt(supply.rows[0]?.circulating_supply ?? 0).toString(),
      },
    };
  });

  app.get("/v2/owners/:ownerPubkeyHash/balances", async (request, reply) => {
    const params = hex32Params.safeParse(request.params);
    if (!params.success || !params.data.ownerPubkeyHash) {
      return reply.code(400).send({ ok: false, error: params.success ? "ownerPubkeyHash required" : params.error.message });
    }
    const rows = await pool.query<{
      asset_id: Buffer;
      balance: string | bigint | number;
    }>(
      `
        select asset_id, balance
        from indexer.asset_balances
        where owner_pubkey_hash = $1
        order by asset_id asc
      `,
      [Buffer.from(params.data.ownerPubkeyHash, "hex")],
    );
    return {
      ok: true,
      ownerPubkeyHash: params.data.ownerPubkeyHash,
      balances: rows.rows.map((row) => ({
        assetId: hex(row.asset_id),
        balance: BigInt(row.balance).toString(),
      })),
    };
  });

  app.get("/v2/owners/:ownerPubkeyHash/assets/:assetId/balance", async (request, reply) => {
    const params = hex32Params.safeParse(request.params);
    if (!params.success || !params.data.ownerPubkeyHash || !params.data.assetId) {
      return reply.code(400).send({ ok: false, error: params.success ? "ownerPubkeyHash and assetId required" : params.error.message });
    }
    const row = await pool.query<{ balance: string | bigint | number }>(
      `
        select balance
        from indexer.asset_balances
        where owner_pubkey_hash = $1 and asset_id = $2
      `,
      [Buffer.from(params.data.ownerPubkeyHash, "hex"), Buffer.from(params.data.assetId, "hex")],
    );
    return {
      ok: true,
      ownerPubkeyHash: params.data.ownerPubkeyHash,
      assetId: params.data.assetId,
      balance: BigInt(row.rows[0]?.balance ?? 0).toString(),
    };
  });

  app.get("/v2/owners/:ownerPubkeyHash/assets/:assetId/utxos", async (request, reply) => {
    const params = hex32Params.safeParse(request.params);
    if (!params.success || !params.data.ownerPubkeyHash || !params.data.assetId) {
      return reply.code(400).send({ ok: false, error: params.success ? "ownerPubkeyHash and assetId required" : params.error.message });
    }
    const rows = await pool.query<{
      tx_id: Buffer;
      output_index: number;
      amount: string | bigint | number;
      owner_pubkey_hash: Buffer;
      created_in_block_height: string | bigint | number;
      asset_id: Buffer;
    }>(
      `
        select tx_id, output_index, amount, owner_pubkey_hash, created_in_block_height, asset_id
        from indexer.utxo_set
        where owner_pubkey_hash = $1 and asset_id = $2
        order by created_in_block_height asc, tx_id asc, output_index asc
      `,
      [Buffer.from(params.data.ownerPubkeyHash, "hex"), Buffer.from(params.data.assetId, "hex")],
    );
    return {
      ok: true,
      ownerPubkeyHash: params.data.ownerPubkeyHash,
      assetId: params.data.assetId,
      utxos: rows.rows.map((row) => ({
        txId: hex(row.tx_id),
        outputIndex: row.output_index,
        amount: BigInt(row.amount).toString(),
        ownerPubkeyHash: hex(row.owner_pubkey_hash),
        createdInBlockHeight: BigInt(row.created_in_block_height).toString(),
        assetId: hex(row.asset_id),
      })),
    };
  });

  return app;
}
