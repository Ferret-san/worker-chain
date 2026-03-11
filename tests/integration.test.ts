import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  LOCK_P2PKH_ED25519,
  PROTOCOL_VERSION,
  computeTxId,
  encodeSignedTransaction,
  getPublicKey,
  hashOwnerPubkey,
  makeEmptyReplayState,
  signTransactionInput,
  toHex,
  type ChainConfig,
  type SignedTransaction,
} from "@worker-chain/core";
import { PGlite } from "@electric-sql/pglite";
import { Pool as PGlitePool } from "@middle-management/pglite-pg-adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { InMemoryPublicChainStore } from "../apps/publisher/src/in-memory.js";
import { buildQueryServer } from "../apps/query-api/src/app.js";
import { SequencerWorkerHarness } from "../apps/sequencer-api/src/test-harness.js";
import { VerifierService } from "../apps/verifier/src/service.js";
import { buildGenesisArtifacts } from "../scripts/create-genesis.js";

const alicePrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const bobPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 51);
const sequencerPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 101);
const adminToken = "test-admin-token";

const alicePubkey = getPublicKey(alicePrivateKey);
const bobPubkey = getPublicKey(bobPrivateKey);
const sequencerPubkey = getPublicKey(sequencerPrivateKey);

let verifierDb: any;
let verifierPool: PGlitePool;
let queryApp: ReturnType<typeof buildQueryServer>;
let sequencer: SequencerWorkerHarness;
let publicChain: InMemoryPublicChainStore;
let verifierService: VerifierService;

const chainConfig: ChainConfig = {
  chainId: "wc-local",
  version: PROTOCOL_VERSION,
  genesisSupply: 1000n,
  sequencerPubkey,
  maxInputs: 16,
  maxOutputs: 16,
  maxTxBytes: 4096,
  maxFutureSkewMs: 30_000n,
};

function buildTransferTx(): SignedTransaction {
  const genesisTxId = computeTxId({
    version: PROTOCOL_VERSION,
    chainId: chainConfig.chainId,
    txType: "genesis",
    inputs: [],
    outputs: [
      {
        amount: 1000n,
        ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
  });
  const txBody = {
    version: PROTOCOL_VERSION,
    chainId: chainConfig.chainId,
    txType: "transfer" as const,
    inputs: [{ txId: genesisTxId, outputIndex: 0 }],
    outputs: [
      {
        amount: 250n,
        ownerPubkeyHash: hashOwnerPubkey(bobPubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
      {
        amount: 750n,
        ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
  };
  return {
    ...txBody,
    witnesses: [
      {
        pubkey: alicePubkey,
        signature: signTransactionInput(txBody, 0, alicePrivateKey),
      },
    ],
  };
}

async function applyMigrationSet(db: PGlite, files: readonly string[]): Promise<void> {
  for (const file of files) {
    const sql = await readFile(join(process.cwd(), "db", "migrations", file), "utf8");
    await db.exec(sql);
  }
}

describe("worker + durable object integration", () => {
  beforeAll(async () => {
    verifierDb = new PGlite();
    verifierPool = new PGlitePool({ pglite: verifierDb });
    await applyMigrationSet(verifierDb, ["003_indexer.sql", "005_indexer_v2.sql"]);

    publicChain = new InMemoryPublicChainStore();
    sequencer = new SequencerWorkerHarness(
      {
        CHAIN_ID: chainConfig.chainId,
        CHAIN_VERSION: String(chainConfig.version),
        GENESIS_SUPPLY: chainConfig.genesisSupply.toString(),
        SEQUENCER_PUBLIC_KEY_HEX: toHex(sequencerPubkey),
        SEQUENCER_PRIVATE_KEY_HEX: toHex(sequencerPrivateKey),
        ADMIN_TOKEN: adminToken,
        MAX_INPUTS: String(chainConfig.maxInputs),
        MAX_OUTPUTS: String(chainConfig.maxOutputs),
        MAX_TX_BYTES: String(chainConfig.maxTxBytes),
        MAX_FUTURE_SKEW_MS: chainConfig.maxFutureSkewMs.toString(),
        BLOCK_INTERVAL_MS: "0",
        PUBLICATION_RETRY_MS: "1000",
        ONCHAINDB_ENDPOINT: "memory://onchaindb",
        ONCHAINDB_APP_ID: "worker-chain-test",
        ONCHAINDB_APP_KEY: "test-app-key",
      },
      publicChain,
    );

    const genesis = await buildGenesisArtifacts({
      chainId: chainConfig.chainId,
      sequencerPublicKeyHex: toHex(sequencerPubkey),
      sequencerPrivateKeyHex: toHex(sequencerPrivateKey),
      allocationsPath: join(process.cwd(), "tests", "fixtures", "genesis-allocations.json"),
      timestampMs: 1_000n,
    });
    const bootstrap = await sequencer.fetch("/admin/bootstrap", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-admin-token": adminToken,
      },
      body: JSON.stringify({ block: genesis.bootstrapPayload.block }),
    });
    expect(bootstrap.status).toBe(201);

    verifierService = new VerifierService(
      publicChain,
      verifierPool,
      chainConfig,
      makeEmptyReplayState(),
      1000,
    );
    await verifierService.initialize();
    await verifierService.rebuildFromScratch();

    queryApp = buildQueryServer(verifierPool);
  });

  afterAll(async () => {
    await queryApp?.close();
    await verifierService?.stop();
    await verifierDb?.close();
  });

  it("submits, seals, publishes, verifies, and serves a transfer", async () => {
    const transferTx = buildTransferTx();
    const response = await sequencer.fetch("/v1/tx", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rawTxHex: toHex(encodeSignedTransaction(transferTx)) }),
    });
    expect(response.status).toBe(202);

    const health = await sequencer.fetch("/healthz");
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toMatchObject({
      ok: true,
      height: "1",
      lastPublishedHeight: "1",
      blockCount: 2,
    });

    const verifiedCount = await verifierService.catchUpAvailable();
    expect(verifiedCount).toBe(2);

    const bobBalance = await queryApp.inject({
      method: "GET",
      url: `/v1/owners/${toHex(hashOwnerPubkey(bobPubkey))}/balance`,
    });
    expect(bobBalance.statusCode).toBe(200);
    expect(bobBalance.json()).toMatchObject({ ok: true, balance: "250" });

    const aliceBalance = await queryApp.inject({
      method: "GET",
      url: `/v1/owners/${toHex(hashOwnerPubkey(alicePubkey))}/balance`,
    });
    expect(aliceBalance.statusCode).toBe(200);
    expect(aliceBalance.json()).toMatchObject({ ok: true, balance: "750" });

    const block = await queryApp.inject({ method: "GET", url: "/v1/blocks/1" });
    expect(block.statusCode).toBe(200);
    expect(block.json()).toMatchObject({
      ok: true,
      block: {
        height: "1",
        txCount: 1,
        txs: [{ txId: toHex(computeTxId(transferTx)), txType: "transfer" }],
      },
    });
  });
});
