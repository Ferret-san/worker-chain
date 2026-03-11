import { describe, expect, it } from "vitest";

import {
  LOCK_P2PKH_ED25519,
  PROTOCOL_VERSION,
  computeBlockBodyHash,
  computeBlockHash,
  computeTxId,
  getPublicKey,
  hashOwnerPubkey,
  makeEmptyReplayState,
  outPointKey,
  signBlock,
  signTransactionInput,
  validateAndApplyBlock,
  validateTransactionAgainstState,
  validateTransactionSyntax,
  type Block,
  type ChainConfig,
  type ReplayState,
  type SignedTransaction,
} from "../src/index.js";

const alicePrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const bobPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 51);
const sequencerPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 101);

const alicePubkey = getPublicKey(alicePrivateKey);
const bobPubkey = getPublicKey(bobPrivateKey);
const sequencerPubkey = getPublicKey(sequencerPrivateKey);

const config: ChainConfig = {
  chainId: "wc-local",
  version: PROTOCOL_VERSION,
  genesisSupply: 1000n,
  sequencerPubkey,
  maxInputs: 16,
  maxOutputs: 16,
  maxTxBytes: 4096,
  maxFutureSkewMs: 10_000n,
  nowMs: 5_000n,
};

function genesisTx(): SignedTransaction {
  return {
    version: PROTOCOL_VERSION,
    chainId: config.chainId,
    txType: "genesis",
    inputs: [],
    outputs: [
      {
        amount: 1000n,
        ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
    witnesses: [],
  };
}

function transferFromGenesis(overrides?: Partial<SignedTransaction>): SignedTransaction {
  const baseBody: SignedTransaction = {
    version: PROTOCOL_VERSION,
    chainId: config.chainId,
    txType: "transfer",
    inputs: [
      {
        txId: computeTxId(genesisTx()),
        outputIndex: 0,
      },
    ],
    outputs: [
      {
        amount: 400n,
        ownerPubkeyHash: hashOwnerPubkey(bobPubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
      {
        amount: 600n,
        ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
    witnesses: [],
  };
  const signed: SignedTransaction = {
    ...baseBody,
    witnesses: [
      {
        pubkey: alicePubkey,
        signature: signTransactionInput(baseBody, 0, alicePrivateKey),
      },
    ],
  };
  return { ...signed, ...overrides };
}

function genesisState(): ReplayState {
  const tx = genesisTx();
  const header = {
    version: PROTOCOL_VERSION,
    chainId: config.chainId,
    height: 0n,
    prevBlockHash: new Uint8Array(32),
    timestampMs: 1_000n,
    txCount: 1,
    bodyHash: computeBlockBodyHash([computeTxId(tx)]),
    sequencerPubkey,
  };
  const block: Block = {
    header,
    txs: [tx],
    blockHash: computeBlockHash(header),
    sequencerSignature: signBlock(header, sequencerPrivateKey),
  };
  const result = validateAndApplyBlock(block, makeEmptyReplayState(), config);
  if (!result.ok) {
    throw new Error(result.error.code);
  }
  return result.value;
}

describe("core negative validation", () => {
  it("rejects duplicate inputs", () => {
    const tx = transferFromGenesis({
      inputs: [
        { txId: computeTxId(genesisTx()), outputIndex: 0 },
        { txId: computeTxId(genesisTx()), outputIndex: 0 },
      ],
      witnesses: [
        {
          pubkey: alicePubkey,
          signature: signTransactionInput(
            {
              version: PROTOCOL_VERSION,
              chainId: config.chainId,
              txType: "transfer",
              inputs: [
                { txId: computeTxId(genesisTx()), outputIndex: 0 },
                { txId: computeTxId(genesisTx()), outputIndex: 0 },
              ],
              outputs: [
                {
                  amount: 400n,
                  ownerPubkeyHash: hashOwnerPubkey(bobPubkey),
                  lockType: LOCK_P2PKH_ED25519,
                },
                {
                  amount: 600n,
                  ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
                  lockType: LOCK_P2PKH_ED25519,
                },
              ],
            },
            0,
            alicePrivateKey,
          ),
        },
        {
          pubkey: alicePubkey,
          signature: signTransactionInput(
            {
              version: PROTOCOL_VERSION,
              chainId: config.chainId,
              txType: "transfer",
              inputs: [
                { txId: computeTxId(genesisTx()), outputIndex: 0 },
                { txId: computeTxId(genesisTx()), outputIndex: 0 },
              ],
              outputs: [
                {
                  amount: 400n,
                  ownerPubkeyHash: hashOwnerPubkey(bobPubkey),
                  lockType: LOCK_P2PKH_ED25519,
                },
                {
                  amount: 600n,
                  ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
                  lockType: LOCK_P2PKH_ED25519,
                },
              ],
            },
            1,
            alicePrivateKey,
          ),
        },
      ],
    });
    const result = validateTransactionSyntax(tx, config);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("ERR_DUP_INPUT");
    }
  });

  it("rejects unknown outpoints", () => {
    const tx = transferFromGenesis({
      inputs: [{ txId: new Uint8Array(32), outputIndex: 9 }],
      witnesses: [
        {
          pubkey: alicePubkey,
          signature: signTransactionInput(
            {
              version: PROTOCOL_VERSION,
              chainId: config.chainId,
              txType: "transfer",
              inputs: [{ txId: new Uint8Array(32), outputIndex: 9 }],
              outputs: [
                {
                  amount: 400n,
                  ownerPubkeyHash: hashOwnerPubkey(bobPubkey),
                  lockType: LOCK_P2PKH_ED25519,
                },
                {
                  amount: 600n,
                  ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
                  lockType: LOCK_P2PKH_ED25519,
                },
              ],
            },
            0,
            alicePrivateKey,
          ),
        },
      ],
    });
    const result = validateTransactionAgainstState(tx, {
      get: () => undefined,
      has: () => false,
    }, config);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("ERR_UNKNOWN_OUTPOINT");
    }
  });

  it("rejects bad signatures", () => {
    const state = genesisState();
    const tx = transferFromGenesis();
    const badSignature = new Uint8Array(tx.witnesses[0]!.signature);
    badSignature[0] = badSignature[0]! ^ 0xff;
    const result = validateTransactionAgainstState(
      {
        ...tx,
        witnesses: [{ pubkey: alicePubkey, signature: badSignature }],
      },
      {
        get: (outPoint) => state.utxos.get(outPointKey(outPoint)),
        has: (outPoint) => state.utxos.has(outPointKey(outPoint)),
      },
      config,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("ERR_BAD_SIGNATURE");
    }
  });

  it("rejects already spent outpoints inside a block", () => {
    const state = genesisState();
    const spendA = transferFromGenesis();
    const spendB = transferFromGenesis({
      outputs: [
        {
          amount: 300n,
          ownerPubkeyHash: hashOwnerPubkey(bobPubkey),
          lockType: LOCK_P2PKH_ED25519,
        },
        {
          amount: 700n,
          ownerPubkeyHash: hashOwnerPubkey(alicePubkey),
          lockType: LOCK_P2PKH_ED25519,
        },
      ],
      witnesses: [],
    });
    const spendBSigned: SignedTransaction = {
      ...spendB,
      witnesses: [
        {
          pubkey: alicePubkey,
          signature: signTransactionInput(spendB, 0, alicePrivateKey),
        },
      ],
    };
    const header = {
      version: PROTOCOL_VERSION,
      chainId: config.chainId,
      height: 1n,
      prevBlockHash: state.tipBlockHash,
      timestampMs: 2_000n,
      txCount: 2,
      bodyHash: computeBlockBodyHash([computeTxId(spendA), computeTxId(spendBSigned)]),
      sequencerPubkey,
    };
    const block: Block = {
      header,
      txs: [spendA, spendBSigned],
      blockHash: computeBlockHash(header),
      sequencerSignature: signBlock(header, sequencerPrivateKey),
    };
    const result = validateAndApplyBlock(block, state, config);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("ERR_ALREADY_SPENT");
    }
  });

  it("rejects bad body hashes", () => {
    const state = genesisState();
    const tx = transferFromGenesis();
    const header = {
      version: PROTOCOL_VERSION,
      chainId: config.chainId,
      height: 1n,
      prevBlockHash: state.tipBlockHash,
      timestampMs: 2_000n,
      txCount: 1,
      bodyHash: new Uint8Array(32),
      sequencerPubkey,
    };
    const block: Block = {
      header,
      txs: [tx],
      blockHash: computeBlockHash(header),
      sequencerSignature: signBlock(header, sequencerPrivateKey),
    };
    const result = validateAndApplyBlock(block, state, config);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("ERR_BAD_BODY_HASH");
    }
  });

  it("rejects bad block signatures", () => {
    const state = genesisState();
    const tx = transferFromGenesis();
    const header = {
      version: PROTOCOL_VERSION,
      chainId: config.chainId,
      height: 1n,
      prevBlockHash: state.tipBlockHash,
      timestampMs: 2_000n,
      txCount: 1,
      bodyHash: computeBlockBodyHash([computeTxId(tx)]),
      sequencerPubkey,
    };
    const signature = signBlock(header, sequencerPrivateKey);
    signature[0] = signature[0]! ^ 0xff;
    const block: Block = {
      header,
      txs: [tx],
      blockHash: computeBlockHash(header),
      sequencerSignature: signature,
    };
    const result = validateAndApplyBlock(block, state, config);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("ERR_BAD_BLOCK_SIG");
    }
  });
});
