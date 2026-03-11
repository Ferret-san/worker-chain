import { computeBlockBodyHash, computeBlockHash, computeTxId, signBlock, type Block, type ChainConfig, type ReplayState, type SignedTransaction } from "@worker-chain/core";

export function buildBlock(
  txs: readonly SignedTransaction[],
  previousState: ReplayState,
  config: ChainConfig,
  sequencerPrivateKey: Uint8Array,
): Block {
  const txIds = txs.map((tx) => computeTxId(tx));
  const nowMs = BigInt(Date.now());
  const lastTimestampMs = previousState.lastTimestampMs ?? -1n;
  const timestampMs = nowMs > lastTimestampMs ? nowMs : lastTimestampMs;
  const header = {
    version: config.version,
    chainId: config.chainId,
    height: previousState.height + 1n,
    prevBlockHash: previousState.tipBlockHash,
    timestampMs,
    txCount: txs.length,
    bodyHash: computeBlockBodyHash(txIds),
    sequencerPubkey: config.sequencerPubkey,
  };
  return {
    header,
    txs,
    blockHash: computeBlockHash(header),
    sequencerSignature: signBlock(header, sequencerPrivateKey),
  };
}
