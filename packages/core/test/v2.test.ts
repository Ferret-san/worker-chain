import { describe, expect, it } from "vitest";

import {
  LOCK_P2PKH_ED25519,
  PROTOCOL_V2_VERSION,
  computeBlockBodyHash,
  computeBlockHash,
  computeTxId,
  getPublicKey,
  hashOwnerPubkey,
  makeEmptyReplayState,
  signBlock,
  signTransactionInput,
  validateAndApplyBlock,
  validateTransactionAgainstState,
  type Block,
  type ChainConfig,
  type SignedTransaction,
} from "../src/index.js";

const alicePrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const bobPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 51);
const sequencerPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 101);
const assetId = Uint8Array.from({ length: 32 }, (_, index) => 200 + index);

const alicePubkey = getPublicKey(alicePrivateKey);
const bobPubkey = getPublicKey(bobPrivateKey);
const sequencerPubkey = getPublicKey(sequencerPrivateKey);

const config: ChainConfig = {
  chainId: "wc-v2-local",
  version: PROTOCOL_V2_VERSION,
  genesisSupply: 0n,
  sequencerPubkey,
  maxInputs: 16,
  maxOutputs: 16,
  maxTxBytes: 4096,
  maxFutureSkewMs: 10_000n,
  nowMs: 10_000n,
};

function assetCreateTx(): SignedTransaction {
  return {
    version: PROTOCOL_V2_VERSION,
    chainId: config.chainId,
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

function transferTx(assetCreate: SignedTransaction): SignedTransaction {
  const body = {
    version: PROTOCOL_V2_VERSION,
    chainId: config.chainId,
    txType: "transfer" as const,
    inputs: [{ txId: computeTxId(assetCreate), outputIndex: 0 }],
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

function mintTx(): SignedTransaction {
  return {
    version: PROTOCOL_V2_VERSION,
    chainId: config.chainId,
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

function burnTx(mint: SignedTransaction): SignedTransaction {
  const body = {
    version: PROTOCOL_V2_VERSION,
    chainId: config.chainId,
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

function blockFor(height: bigint, prevBlockHash: Uint8Array, timestampMs: bigint, txs: SignedTransaction[]): Block {
  const header = {
    version: PROTOCOL_V2_VERSION,
    chainId: config.chainId,
    height,
    prevBlockHash,
    timestampMs,
    txCount: txs.length,
    bodyHash: computeBlockBodyHash(txs.map((tx) => computeTxId(tx))),
    sequencerPubkey,
  };
  return {
    header,
    txs,
    blockHash: computeBlockHash(header),
    sequencerSignature: signBlock(header, sequencerPrivateKey),
  };
}

describe("v2 multi-asset replay", () => {
  it("replays asset create, transfer, mint, and burn", () => {
    const create = assetCreateTx();
    const transfer = transferTx(create);
    const mint = mintTx();
    const burn = burnTx(mint);

    const state0 = validateAndApplyBlock(blockFor(0n, new Uint8Array(32), 1_000n, [create]), makeEmptyReplayState(), config);
    expect(state0.ok).toBe(true);
    if (!state0.ok) {
      return;
    }

    const state1 = validateAndApplyBlock(blockFor(1n, state0.value.tipBlockHash, 1_100n, [transfer]), state0.value, config);
    expect(state1.ok).toBe(true);
    if (!state1.ok) {
      return;
    }

    const state2 = validateAndApplyBlock(blockFor(2n, state1.value.tipBlockHash, 1_200n, [mint]), state1.value, config);
    expect(state2.ok).toBe(true);
    if (!state2.ok) {
      return;
    }

    const state3 = validateAndApplyBlock(blockFor(3n, state2.value.tipBlockHash, 1_300n, [burn]), state2.value, config);
    expect(state3.ok).toBe(true);
    if (!state3.ok) {
      return;
    }

    expect(state3.value.assetSupplies.get(Buffer.from(assetId).toString("hex"))).toBe(130n);
    const balances = [...state3.value.utxos.values()].reduce(
      (totals, utxo) => {
        const owner = Buffer.from(utxo.ownerPubkeyHash).toString("hex");
        totals.set(owner, (totals.get(owner) ?? 0n) + utxo.amount);
        return totals;
      },
      new Map<string, bigint>(),
    );
    expect(balances.get(Buffer.from(hashOwnerPubkey(alicePubkey)).toString("hex"))).toBe(100n);
    expect(balances.get(Buffer.from(hashOwnerPubkey(bobPubkey)).toString("hex"))).toBe(30n);
  });

  it("rejects transferring outputs for an asset not present in inputs", () => {
    const create = assetCreateTx();
    const badTransferBody = {
      version: PROTOCOL_V2_VERSION,
      chainId: config.chainId,
      txType: "transfer" as const,
      inputs: [{ txId: computeTxId(create), outputIndex: 0 }],
      outputs: [
        {
          assetId: Uint8Array.from({ length: 32 }, (_, index) => 10 + index),
          amount: 100n,
          ownerPubkeyHash: hashOwnerPubkey(bobPubkey),
          lockType: LOCK_P2PKH_ED25519,
        },
      ],
    };
    const badTransfer: SignedTransaction = {
      ...badTransferBody,
      witnesses: [{ pubkey: alicePubkey, signature: signTransactionInput(badTransferBody, 0, alicePrivateKey) }],
    };

    const state = validateAndApplyBlock(blockFor(0n, new Uint8Array(32), 1_000n, [create]), makeEmptyReplayState(), config);
    expect(state.ok).toBe(true);
    if (!state.ok) {
      return;
    }

    const validation = validateTransactionAgainstState(badTransfer, {
      get: (outPoint) => state.value.utxos.get(`${Buffer.from(outPoint.txId).toString("hex")}:${outPoint.outputIndex}`),
      has: (outPoint) => state.value.utxos.has(`${Buffer.from(outPoint.txId).toString("hex")}:${outPoint.outputIndex}`),
    }, config, state.value);
    expect(validation.ok).toBe(false);
    if (!validation.ok) {
      expect(validation.error.code).toBe("ERR_VALUE_MISMATCH");
    }
  });
});
