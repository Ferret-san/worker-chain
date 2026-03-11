import { describe, expect, it } from "vitest";

import {
  LOCK_P2PKH_ED25519,
  PROTOCOL_VERSION,
  blockSigningMessage,
  computeBlockBodyHash,
  computeBlockHash,
  computeTxId,
  decodeSignedTransaction,
  encodeSignedTransaction,
  getPublicKey,
  hashOwnerPubkey,
  makeEmptyReplayState,
  signBlock,
  signTransactionInput,
  toHex,
  validateAndApplyBlock,
  verifyBlockSignature,
  verifyTransactionSignatures,
  type Block,
  type ChainConfig,
  type SignedTransaction,
} from "../src/index.js";

const ownerPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const recipientPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 51);
const sequencerPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 101);

const ownerPubkey = getPublicKey(ownerPrivateKey);
const recipientPubkey = getPublicKey(recipientPrivateKey);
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
  nowMs: 2_000n,
};

function buildGenesisTx(): SignedTransaction {
  return {
    version: PROTOCOL_VERSION,
    chainId: config.chainId,
    txType: "genesis",
    inputs: [],
    outputs: [
      {
        amount: 1000n,
        ownerPubkeyHash: hashOwnerPubkey(ownerPubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
    witnesses: [],
  };
}

function buildTransferTx(genesisTx: SignedTransaction): SignedTransaction {
  const tx: SignedTransaction = {
    version: PROTOCOL_VERSION,
    chainId: config.chainId,
    txType: "transfer",
    inputs: [
      {
        txId: computeTxId(genesisTx),
        outputIndex: 0,
      },
    ],
    outputs: [
      {
        amount: 250n,
        ownerPubkeyHash: hashOwnerPubkey(recipientPubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
      {
        amount: 750n,
        ownerPubkeyHash: hashOwnerPubkey(ownerPubkey),
        lockType: LOCK_P2PKH_ED25519,
      },
    ],
    witnesses: [],
  };
  return {
    ...tx,
    witnesses: [
      {
        pubkey: ownerPubkey,
        signature: signTransactionInput(tx, 0, ownerPrivateKey),
      },
    ],
  };
}

describe("core protocol", () => {
  it("encodes and decodes signed transactions losslessly", () => {
    const tx = buildTransferTx(buildGenesisTx());
    const encoded = encodeSignedTransaction(tx);
    const decoded = decodeSignedTransaction(encoded);
    expect(decoded).toEqual(tx);
  });

  it("matches golden tx ids and block hashes", () => {
    const genesisTx = buildGenesisTx();
    const transferTx = buildTransferTx(genesisTx);

    expect(toHex(computeTxId(genesisTx))).toBe(
      "db91e7376bc9d0071e24bbe29f21cb7382eba692ee6613af2af95a54127eca01",
    );
    expect(toHex(computeTxId(transferTx))).toBe(
      "7610ff914663355b7a4b2e3a2008fee7f96156d31e5d8f97b3c9826cb22028cc",
    );

    const txIds = [computeTxId(genesisTx), computeTxId(transferTx)];
    const header = {
      version: PROTOCOL_VERSION,
      chainId: config.chainId,
      height: 0n,
      prevBlockHash: new Uint8Array(32),
      timestampMs: 1_500n,
      txCount: 2,
      bodyHash: computeBlockBodyHash(txIds),
      sequencerPubkey,
    } as const;
    const blockHash = computeBlockHash(header);
    expect(toHex(header.bodyHash)).toBe(
      "54474700d73a8b1844600afd401797a2b9f9c5e34a33bfd5f16cddbf88329fa2",
    );
    expect(toHex(blockHash)).toBe(
      "c9076c6b07f92c3a36100d9ea5b2504358b8a48c5101ba84c6cca2ab2d6e7bb9",
    );
  });

  it("verifies transaction and block signatures", () => {
    const genesisTx = buildGenesisTx();
    const transferTx = buildTransferTx(genesisTx);
    expect(verifyTransactionSignatures(transferTx)).toBe(true);

    const header = {
      version: PROTOCOL_VERSION,
      chainId: config.chainId,
      height: 0n,
      prevBlockHash: new Uint8Array(32),
      timestampMs: 1_500n,
      txCount: 2,
      bodyHash: computeBlockBodyHash([computeTxId(genesisTx), computeTxId(transferTx)]),
      sequencerPubkey,
    };
    const signature = signBlock(header, sequencerPrivateKey);
    const blockHash = computeBlockHash(header);
    expect(toHex(blockSigningMessage(blockHash))).toBe(
      "57432f424c4f434b5349472f5631c9076c6b07f92c3a36100d9ea5b2504358b8a48c5101ba84c6cca2ab2d6e7bb9",
    );
    expect(verifyBlockSignature(blockHash, signature, sequencerPubkey)).toBe(true);
  });

  it("replays a valid genesis plus transfer chain", () => {
    const genesisTx = buildGenesisTx();
    const transferTx = buildTransferTx(genesisTx);

    const genesisHeader = {
      version: PROTOCOL_VERSION,
      chainId: config.chainId,
      height: 0n,
      prevBlockHash: new Uint8Array(32),
      timestampMs: 1_000n,
      txCount: 1,
      bodyHash: computeBlockBodyHash([computeTxId(genesisTx)]),
      sequencerPubkey,
    };
    const genesisBlock: Block = {
      header: genesisHeader,
      txs: [genesisTx],
      blockHash: computeBlockHash(genesisHeader),
      sequencerSignature: signBlock(genesisHeader, sequencerPrivateKey),
    };
    const afterGenesis = validateAndApplyBlock(genesisBlock, makeEmptyReplayState(), config);
    expect(afterGenesis.ok).toBe(true);
    if (!afterGenesis.ok) {
      return;
    }

    const transferHeader = {
      version: PROTOCOL_VERSION,
      chainId: config.chainId,
      height: 1n,
      prevBlockHash: genesisBlock.blockHash,
      timestampMs: 1_500n,
      txCount: 1,
      bodyHash: computeBlockBodyHash([computeTxId(transferTx)]),
      sequencerPubkey,
    };
    const transferBlock: Block = {
      header: transferHeader,
      txs: [transferTx],
      blockHash: computeBlockHash(transferHeader),
      sequencerSignature: signBlock(transferHeader, sequencerPrivateKey),
    };
    const finalState = validateAndApplyBlock(transferBlock, afterGenesis.value, config);
    expect(finalState.ok).toBe(true);
    if (!finalState.ok) {
      return;
    }
    const amounts = [...finalState.value.utxos.values()].map((utxo) => utxo.amount).sort();
    expect(amounts).toEqual([250n, 750n]);
  });
});
