import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  LOCK_P2PKH_ED25519,
  PROTOCOL_V2_VERSION,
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

const alicePrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const bobPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 51);
const sequencerPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 101);
const assetId = Uint8Array.from({ length: 32 }, (_, index) => 150 + index);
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
  chainId: "wc-v2-local",
  version: PROTOCOL_V2_VERSION,
  genesisSupply: 0n,
  sequencerPubkey,
  maxInputs: 16,
  maxOutputs: 16,
  maxTxBytes: 4096,
  maxFutureSkewMs: 30_000n,
};

async function applyMigrationSet(db: PGlite, files: readonly string[]): Promise<void> {
  for (const file of files) {
    const sql = await readFile(join(process.cwd(), "db", "migrations", file), "utf8");
    await db.exec(sql);
  }
}

function assetCreateTx(): SignedTransaction {
  return {
    version: PROTOCOL_V2_VERSION,
    chainId: chainConfig.chainId,
    txType: "asset_create",
    inputs: [],
    outputs: [
      {
        assetId,
        amount: 100n,
        ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
    witnesses: [],
  };
}

function mintTx(): SignedTransaction {
  return {
    version: PROTOCOL_V2_VERSION,
    chainId: chainConfig.chainId,
    txType: "mint",
    inputs: [],
    outputs: [
      {
        assetId,
        amount: 50n,
        ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
    witnesses: [],
  };
}

function transferTx(create: SignedTransaction): SignedTransaction {
  const body = {
    version: PROTOCOL_V2_VERSION,
    chainId: chainConfig.chainId,
    txType: "transfer" as const,
    inputs: [{ txId: computeTxId(create), outputIndex: 0 }],
    outputs: [
      {
        assetId,
        amount: 30n,
        ownerPubkeyHash: hashOwnerPubkey(bobPubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
      {
        assetId,
        amount: 70n,
        ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
  };
  return {
    ...body,
    witnesses: [{ pubkey: alicePubkey, signature: signTransactionInput(body, 0, alicePrivateKey) }],
  };
}

function burnTx(mint: SignedTransaction): SignedTransaction {
  const body = {
    version: PROTOCOL_V2_VERSION,
    chainId: chainConfig.chainId,
    txType: "burn" as const,
    inputs: [{ txId: computeTxId(mint), outputIndex: 0 }],
    outputs: [
      {
        assetId,
        amount: 30n,
        ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
  };
  return {
    ...body,
    witnesses: [{ pubkey: alicePubkey, signature: signTransactionInput(body, 0, alicePrivateKey) }],
  };
}

describe("v2 worker integration", () => {
  beforeAll(async () => {
    verifierDb = new PGlite();
    verifierPool = new PGlitePool({ pglite: verifierDb });
    await applyMigrationSet(verifierDb, ["003_indexer.sql", "005_indexer_v2.sql"]);

    publicChain = new InMemoryPublicChainStore();
    sequencer = new SequencerWorkerHarness(
      {
        CHAIN_ID: chainConfig.chainId,
        CHAIN_VERSION: String(chainConfig.version),
        GENESIS_SUPPLY: "0",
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

  it("creates, mints, transfers, burns, and indexes a v2 asset", async () => {
    const create = assetCreateTx();
    const createResponse = await sequencer.fetch("/v2/admin/tx", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-admin-token": adminToken,
      },
      body: JSON.stringify({ rawTxHex: toHex(encodeSignedTransaction(create)) }),
    });
    expect(createResponse.status).toBe(202);

    const mint = mintTx();
    const mintResponse = await sequencer.fetch("/v2/admin/tx", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-admin-token": adminToken,
      },
      body: JSON.stringify({ rawTxHex: toHex(encodeSignedTransaction(mint)) }),
    });
    expect(mintResponse.status).toBe(202);

    const transfer = transferTx(create);
    const transferResponse = await sequencer.fetch("/v2/tx", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rawTxHex: toHex(encodeSignedTransaction(transfer)) }),
    });
    expect(transferResponse.status).toBe(202);

    const burn = burnTx(mint);
    const burnResponse = await sequencer.fetch("/v2/tx", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rawTxHex: toHex(encodeSignedTransaction(burn)) }),
    });
    expect(burnResponse.status).toBe(202);

    const health = await sequencer.fetch("/healthz");
    await expect(health.json()).resolves.toMatchObject({
      ok: true,
      height: "3",
      lastPublishedHeight: "3",
      blockCount: 4,
    });

    const verifiedCount = await verifierService.catchUpAvailable();
    expect(verifiedCount).toBe(4);

    const supply = await queryApp.inject({
      method: "GET",
      url: `/v2/assets/${toHex(assetId)}/supply`,
    });
    expect(supply.statusCode).toBe(200);
    expect(supply.json()).toMatchObject({
      ok: true,
      asset: {
        assetId: toHex(assetId),
        circulatingSupply: "130",
      },
    });

    const aliceBalance = await queryApp.inject({
      method: "GET",
      url: `/v2/owners/${toHex(hashOwnerPubkey(alicePubkey))}/assets/${toHex(assetId)}/balance`,
    });
    expect(aliceBalance.statusCode).toBe(200);
    expect(aliceBalance.json()).toMatchObject({ ok: true, balance: "100" });

    const bobBalance = await queryApp.inject({
      method: "GET",
      url: `/v2/owners/${toHex(hashOwnerPubkey(bobPubkey))}/assets/${toHex(assetId)}/balance`,
    });
    expect(bobBalance.statusCode).toBe(200);
    expect(bobBalance.json()).toMatchObject({ ok: true, balance: "30" });
  });
});
