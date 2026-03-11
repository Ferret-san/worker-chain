import * as ed25519 from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2";

import type {
  BlockHeader,
  Bytes32,
  PublicKey,
  Signature,
  SignedTransaction,
  TransactionBody,
} from "./types.js";
import { encodeBlockHeader, encodeTxBody } from "./codec.js";
import { concatBytes, encodeU32, sha256, utf8Bytes } from "./utils.js";

ed25519.etc.sha512Sync = (...messages: Uint8Array[]) =>
  sha512(ed25519.etc.concatBytes(...messages));

const OWNER_PREFIX = utf8Bytes("WC/ADDR/V1");
const TX_ID_PREFIX = utf8Bytes("WC/TXID/V1");
const TX_SIG_PREFIX = utf8Bytes("WC/TXSIG/V1");
const BODY_PREFIX = utf8Bytes("WC/BODY/V1");
const BLOCK_PREFIX = utf8Bytes("WC/BLOCK/V1");
const BLOCK_SIG_PREFIX = utf8Bytes("WC/BLOCKSIG/V1");

export function hashOwnerPubkey(pubkey: PublicKey): Bytes32 {
  return sha256(concatBytes(OWNER_PREFIX, pubkey));
}

export function computeTxId(tx: TransactionBody): Bytes32 {
  return sha256(concatBytes(TX_ID_PREFIX, encodeTxBody(tx)));
}

export function txSigningMessage(txId: Bytes32, inputIndex: number): Uint8Array {
  return concatBytes(TX_SIG_PREFIX, txId, encodeU32(inputIndex));
}

export function computeBlockBodyHash(txIds: readonly Bytes32[]): Bytes32 {
  return sha256(concatBytes(BODY_PREFIX, encodeU32(txIds.length), ...txIds));
}

export function computeBlockHash(header: BlockHeader): Bytes32 {
  return sha256(concatBytes(BLOCK_PREFIX, encodeBlockHeader(header)));
}

export function blockSigningMessage(blockHash: Bytes32): Uint8Array {
  return concatBytes(BLOCK_SIG_PREFIX, blockHash);
}

export function signTransactionInput(
  tx: TransactionBody,
  inputIndex: number,
  privateKey: Uint8Array,
): Signature {
  const txId = computeTxId(tx);
  return ed25519.sign(txSigningMessage(txId, inputIndex), privateKey);
}

export function verifyTransactionSignatures(tx: SignedTransaction): boolean {
  const txId = computeTxId(tx);
  return tx.witnesses.every((witness, index) =>
    ed25519.verify(
      witness.signature,
      txSigningMessage(txId, index),
      witness.pubkey,
    ),
  );
}

export function signBlock(header: BlockHeader, privateKey: Uint8Array): Signature {
  return ed25519.sign(blockSigningMessage(computeBlockHash(header)), privateKey);
}

export function verifyBlockSignature(
  blockHash: Bytes32,
  signature: Signature,
  pubkey: PublicKey,
): boolean {
  return ed25519.verify(signature, blockSigningMessage(blockHash), pubkey);
}

export function getPublicKey(privateKey: Uint8Array): PublicKey {
  return ed25519.getPublicKey(privateKey);
}
