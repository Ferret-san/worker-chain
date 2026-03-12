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
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { InMemoryPublicChainStore } from "../apps/publisher/src/in-memory.js";
import { buildQueryServer } from "../apps/query-api/src/app.js";
import { SequencerWorkerHarness } from "../apps/sequencer-api/src/test-harness.js";
import { VerifierService } from "../apps/verifier/src/service.js";
import { X402GatewayHarness } from "../apps/x402-gateway/src/test-harness.js";

const alicePrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const bobPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 51);
const treasuryPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 101);
const wrongPayeePrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 151);
const sequencerPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 201);

const paymentAssetId = Uint8Array.from({ length: 32 }, (_, index) => 11 + index);
const wrongAssetId = Uint8Array.from({ length: 32 }, (_, index) => 101 + index);
const adminToken = "test-admin-token";
const queryApiBaseUrl = "https://query-api.test";

const alicePubkey = getPublicKey(alicePrivateKey);
const bobPubkey = getPublicKey(bobPrivateKey);
const treasuryPubkey = getPublicKey(treasuryPrivateKey);
const wrongPayeePubkey = getPublicKey(wrongPayeePrivateKey);
const sequencerPubkey = getPublicKey(sequencerPrivateKey);

interface GatewayTestContext {
  verifierDb: any;
  queryApp: ReturnType<typeof buildQueryServer>;
  publicChain: InMemoryPublicChainStore;
  sequencer: SequencerWorkerHarness;
  verifierService: VerifierService;
  gateway: X402GatewayHarness;
  currentTimeMs: { value: number };
  directQueryPath: string;
  paidQueryPath: string;
  paymentFundingTx: SignedTransaction;
}

const chainConfig: ChainConfig = {
  chainId: "wc-x402-local",
  version: PROTOCOL_V2_VERSION,
  genesisSupply: 0n,
  sequencerPubkey,
  maxInputs: 16,
  maxOutputs: 16,
  maxTxBytes: 4096,
  maxFutureSkewMs: 30_000n,
};

function ownerHashHex(pubkey: Uint8Array): string {
  return toHex(hashOwnerPubkey(pubkey));
}

function assetCreateTx(assetId: Uint8Array, amount: bigint): SignedTransaction {
  return {
    version: PROTOCOL_V2_VERSION,
    chainId: chainConfig.chainId,
    txType: "asset_create",
    inputs: [],
    outputs: [
      {
        assetId,
        amount,
        ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
    witnesses: [],
  };
}

function transferFromOutput(
  inputTx: SignedTransaction,
  assetId: Uint8Array,
  outputs: readonly { amount: bigint; ownerPubkeyHash: Uint8Array }[],
): SignedTransaction {
  const body = {
    version: PROTOCOL_V2_VERSION,
    chainId: chainConfig.chainId,
    txType: "transfer" as const,
    inputs: [{ txId: computeTxId(inputTx), outputIndex: 0 }],
    outputs: outputs.map((output) => ({
      assetId,
      amount: output.amount,
      ownerPubkeyHash: output.ownerPubkeyHash,
      lockType: LOCK_P2PKH_ED25519,
    })),
  };
  return {
    ...body,
    witnesses: [{ pubkey: alicePubkey, signature: signTransactionInput(body, 0, alicePrivateKey) }],
  };
}

async function applyMigrationSet(db: any, files: readonly string[]): Promise<void> {
  for (const file of files) {
    const sql = await readFile(join(process.cwd(), "db", "migrations", file), "utf8");
    await db.exec(sql);
  }
}

async function submitSequencerTx(
  sequencer: SequencerWorkerHarness,
  path: string,
  tx: SignedTransaction,
  admin = false,
): Promise<void> {
  const response = await sequencer.fetch(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(admin ? { "x-admin-token": adminToken } : {}),
    },
    body: JSON.stringify({ rawTxHex: toHex(encodeSignedTransaction(tx)) }),
  });
  expect(response.status).toBe(202);
}

function createQueryApiFetch(queryApp: ReturnType<typeof buildQueryServer>): typeof fetch {
  return async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== queryApiBaseUrl) {
      throw new Error(`unexpected fetch target ${url.toString()}`);
    }
    const response = await queryApp.inject({
      method: request.method,
      url: `${url.pathname}${url.search}`,
      headers: Object.fromEntries(request.headers.entries()),
      ...(request.method === "GET" || request.method === "HEAD"
        ? {}
        : { payload: Buffer.from(await request.arrayBuffer()) }),
    } as any);
    const headers = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (value !== undefined) {
        headers.set(key, Array.isArray(value) ? value.join(", ") : String(value));
      }
    }
    return new Response(response.body, {
      status: response.statusCode,
      headers,
    });
  };
}

async function createContext(): Promise<GatewayTestContext> {
  const verifierDb: any = new PGlite();
  const verifierPool = new PGlitePool({ pglite: verifierDb });
  await applyMigrationSet(verifierDb, ["003_indexer.sql", "005_indexer_v2.sql"]);

  const publicChain = new InMemoryPublicChainStore();
  const sequencer = new SequencerWorkerHarness(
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

  const paymentCreate = assetCreateTx(paymentAssetId, 200n);
  const protectedTransfer = transferFromOutput(paymentCreate, paymentAssetId, [
    { amount: 30n, ownerPubkeyHash: hashOwnerPubkey(bobPubkey) },
    { amount: 170n, ownerPubkeyHash: hashOwnerPubkey(alicePubkey) },
  ]);
  const paymentFundingTx = {
    version: PROTOCOL_V2_VERSION,
    chainId: chainConfig.chainId,
    txType: "mint" as const,
    inputs: [],
    outputs: [
      {
        assetId: paymentAssetId,
        amount: 200n,
        ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
    witnesses: [],
  };

  await submitSequencerTx(sequencer, "/v2/admin/tx", paymentCreate, true);
  await submitSequencerTx(sequencer, "/v2/tx", protectedTransfer);
  await submitSequencerTx(sequencer, "/v2/admin/tx", paymentFundingTx, true);

  const verifierService = new VerifierService(
    publicChain,
    verifierPool,
    chainConfig,
    makeEmptyReplayState(),
    1000,
  );
  await verifierService.initialize();
  await verifierService.rebuildFromScratch();
  await verifierService.catchUpAvailable();

  const queryApp = buildQueryServer(verifierPool);
  const currentTimeMs = { value: 1_710_000_000_000 };
  const gateway = new X402GatewayHarness(
    {
      QUERY_API_BASE_URL: queryApiBaseUrl,
      CHAIN_VERSION: "2",
      ONCHAINDB_ENDPOINT: "memory://onchaindb",
      ONCHAINDB_APP_ID: "worker-chain-test",
      ONCHAINDB_APP_KEY: "test-app-key",
      PAYMENT_TREASURY_OWNER_PUBKEY_HASH: ownerHashHex(treasuryPubkey),
      PAYMENT_ASSET_ID: toHex(paymentAssetId),
      PAYMENT_PRICE_UNITS: "5",
      QUOTE_TTL_MS: "60000",
    },
    publicChain,
    createQueryApiFetch(queryApp),
    () => currentTimeMs.value,
  );

  const directQueryPath = `/v2/owners/${ownerHashHex(bobPubkey)}/assets/${toHex(paymentAssetId)}/balance`;
  return {
    verifierDb,
    queryApp,
    publicChain,
    sequencer,
    verifierService,
    gateway,
    currentTimeMs,
    directQueryPath,
    paidQueryPath: `/paid${directQueryPath}`,
    paymentFundingTx,
  };
}

async function teardownContext(context: GatewayTestContext | undefined): Promise<void> {
  if (!context) {
    return;
  }
  await context.queryApp.close();
  await context.verifierService.stop();
  await context.verifierDb.close();
}

async function readJson(response: Response): Promise<any> {
  return response.json();
}

function paymentTransferTx(
  fundingTx: SignedTransaction,
  amount: bigint,
  assetId: Uint8Array,
  payeeOwnerHash: Uint8Array,
): SignedTransaction {
  return transferFromOutput(fundingTx, assetId, [
    { amount, ownerPubkeyHash: payeeOwnerHash },
    { amount: 200n - amount, ownerPubkeyHash: hashOwnerPubkey(alicePubkey) },
  ]);
}

async function submitPaymentAndVerify(
  context: GatewayTestContext,
  quoteId: string,
  tx: SignedTransaction,
): Promise<Response> {
  await submitSequencerTx(context.sequencer, "/v2/tx", tx);
  await context.verifierService.catchUpAvailable();
  return context.gateway.fetch(context.paidQueryPath, {
    headers: {
      "x-payment-quote-id": quoteId,
      "x-payment-tx-id": toHex(computeTxId(tx)),
    },
  });
}

describe("x402 gateway", () => {
  let context: GatewayTestContext | undefined;

  beforeEach(async () => {
    context = await createContext();
  });

  afterEach(async () => {
    await teardownContext(context);
    context = undefined;
  });

  it("returns 402 with a quote for an unpaid protected request", async () => {
    const response = await context!.gateway.fetch(context!.paidQueryPath);
    expect(response.status).toBe(402);
    const body = await readJson(response);
    expect(body).toMatchObject({
      ok: false,
      error: { code: "PAYMENT_REQUIRED" },
      payment: {
        quoteId: expect.any(String),
        asset: toHex(paymentAssetId),
        treasuryOwnerPubkeyHash: ownerHashHex(treasuryPubkey),
      },
    });
  });

  it("verifies a published payment tx and proxies the verified Query API response", async () => {
    const unpaid = await context!.gateway.fetch(context!.paidQueryPath);
    const unpaidBody = await readJson(unpaid);
    const quoteId = unpaidBody.payment.quoteId as string;
    const quotedAmount = BigInt(unpaidBody.payment.amountRaw as string);

    const paymentTx = paymentTransferTx(
      context!.paymentFundingTx,
      quotedAmount,
      paymentAssetId,
      hashOwnerPubkey(treasuryPubkey),
    );
    const paid = await submitPaymentAndVerify(context!, quoteId, paymentTx);
    expect(paid.status).toBe(200);

    const direct = await context!.queryApp.inject({ method: "GET", url: context!.directQueryPath });
    expect(await readJson(paid)).toEqual(direct.json());
  });

  it("rejects a payment proof with the wrong amount", async () => {
    const unpaid = await context!.gateway.fetch(context!.paidQueryPath);
    const unpaidBody = await readJson(unpaid);
    const quoteId = unpaidBody.payment.quoteId as string;
    const wrongAmount = BigInt(unpaidBody.payment.amountRaw as string) + 1n;

    const paymentTx = paymentTransferTx(
      context!.paymentFundingTx,
      wrongAmount,
      paymentAssetId,
      hashOwnerPubkey(treasuryPubkey),
    );
    const paid = await submitPaymentAndVerify(context!, quoteId, paymentTx);
    expect(paid.status).toBe(402);
    await expect(readJson(paid)).resolves.toMatchObject({ error: { code: "PAYMENT_AMOUNT_MISMATCH" } });
  });

  it("rejects a payment proof with the wrong asset", async () => {
    const wrongAssetFundingTx = assetCreateTx(wrongAssetId, 200n);
    await submitSequencerTx(context!.sequencer, "/v2/admin/tx", wrongAssetFundingTx, true);
    await context!.verifierService.catchUpAvailable();

    const unpaid = await context!.gateway.fetch(context!.paidQueryPath);
    const unpaidBody = await readJson(unpaid);
    const quoteId = unpaidBody.payment.quoteId as string;
    const quotedAmount = BigInt(unpaidBody.payment.amountRaw as string);

    const paymentTx = paymentTransferTx(
      wrongAssetFundingTx,
      quotedAmount,
      wrongAssetId,
      hashOwnerPubkey(treasuryPubkey),
    );
    const paid = await submitPaymentAndVerify(context!, quoteId, paymentTx);
    expect(paid.status).toBe(402);
    await expect(readJson(paid)).resolves.toMatchObject({ error: { code: "PAYMENT_ASSET_MISMATCH" } });
  });

  it("rejects a payment proof with the wrong payee", async () => {
    const unpaid = await context!.gateway.fetch(context!.paidQueryPath);
    const unpaidBody = await readJson(unpaid);
    const quoteId = unpaidBody.payment.quoteId as string;
    const quotedAmount = BigInt(unpaidBody.payment.amountRaw as string);

    const paymentTx = paymentTransferTx(
      context!.paymentFundingTx,
      quotedAmount,
      paymentAssetId,
      hashOwnerPubkey(wrongPayeePubkey),
    );
    const paid = await submitPaymentAndVerify(context!, quoteId, paymentTx);
    expect(paid.status).toBe(402);
    await expect(readJson(paid)).resolves.toMatchObject({ error: { code: "PAYMENT_PAYEE_MISMATCH" } });
  });

  it("rejects an expired quote even when the payment transaction is finalized", async () => {
    const unpaid = await context!.gateway.fetch(context!.paidQueryPath);
    const unpaidBody = await readJson(unpaid);
    const quoteId = unpaidBody.payment.quoteId as string;
    const quotedAmount = BigInt(unpaidBody.payment.amountRaw as string);

    context!.currentTimeMs.value += 60_001;

    const paymentTx = paymentTransferTx(
      context!.paymentFundingTx,
      quotedAmount,
      paymentAssetId,
      hashOwnerPubkey(treasuryPubkey),
    );
    const paid = await submitPaymentAndVerify(context!, quoteId, paymentTx);
    expect(paid.status).toBe(402);
    const body = await readJson(paid);
    expect(body).toMatchObject({ error: { code: "QUOTE_EXPIRED" } });
    expect(body.payment.quoteId).not.toBe(quoteId);
  });

  it("rejects duplicate redemption of the same quote", async () => {
    const unpaid = await context!.gateway.fetch(context!.paidQueryPath);
    const unpaidBody = await readJson(unpaid);
    const quoteId = unpaidBody.payment.quoteId as string;
    const quotedAmount = BigInt(unpaidBody.payment.amountRaw as string);

    const paymentTx = paymentTransferTx(
      context!.paymentFundingTx,
      quotedAmount,
      paymentAssetId,
      hashOwnerPubkey(treasuryPubkey),
    );
    const firstPaid = await submitPaymentAndVerify(context!, quoteId, paymentTx);
    expect(firstPaid.status).toBe(200);

    const secondPaid = await context!.gateway.fetch(context!.paidQueryPath, {
      headers: {
        "x-payment-quote-id": quoteId,
        "x-payment-tx-id": toHex(computeTxId(paymentTx)),
      },
    });
    expect(secondPaid.status).toBe(409);
    await expect(readJson(secondPaid)).resolves.toMatchObject({ error: { code: "QUOTE_ALREADY_REDEEMED" } });
  });
});
