export const PROTOCOL_VERSION = 1 as const;
export const PROTOCOL_V2_VERSION = 2 as const;
export const LOCK_P2PKH_ED25519 = 1 as const;

export type ProtocolVersion = 1 | 2;
export type Bytes32 = Uint8Array;
export type Bytes64 = Uint8Array;
export type PublicKey = Bytes32;
export type Signature = Bytes64;
export type TxType = "genesis" | "transfer" | "asset_create" | "mint" | "burn";

export interface OutPoint {
  txId: Bytes32;
  outputIndex: number;
}

export interface TxInputBody extends OutPoint {}

export interface TxWitness {
  pubkey: PublicKey;
  signature: Signature;
}

export interface TxOutput {
  amount: bigint;
  ownerPubkeyHash: Bytes32;
  lockType: 1;
  assetId?: Bytes32;
}

export interface TransactionBody {
  version: ProtocolVersion;
  chainId: string;
  txType: TxType;
  inputs: readonly TxInputBody[];
  outputs: readonly TxOutput[];
}

export interface SignedTransaction extends TransactionBody {
  witnesses: readonly TxWitness[];
}

export interface BlockHeader {
  version: ProtocolVersion;
  chainId: string;
  height: bigint;
  prevBlockHash: Bytes32;
  timestampMs: bigint;
  txCount: number;
  bodyHash: Bytes32;
  sequencerPubkey: PublicKey;
}

export interface Block {
  header: BlockHeader;
  txs: readonly SignedTransaction[];
  blockHash: Bytes32;
  sequencerSignature: Signature;
}

export interface AssetRecord {
  assetId: Bytes32;
  createdInTxId: Bytes32;
  createdInBlockHeight: bigint;
}

export interface UtxoRecord {
  outPoint: OutPoint;
  amount: bigint;
  ownerPubkeyHash: Bytes32;
  createdInBlockHeight: bigint;
  assetId?: Bytes32;
}

export interface ReplayState {
  height: bigint;
  tipBlockHash: Bytes32;
  utxos: Map<string, UtxoRecord>;
  assets: Map<string, AssetRecord>;
  assetSupplies: Map<string, bigint>;
  lastTimestampMs?: bigint;
}

export interface ChainConfig {
  chainId: string;
  version: ProtocolVersion;
  genesisSupply: bigint;
  sequencerPubkey: PublicKey;
  maxInputs: number;
  maxOutputs: number;
  maxTxBytes: number;
  maxFutureSkewMs: bigint;
  nowMs?: bigint;
}

export type RejectCode =
  | "ERR_VERSION"
  | "ERR_CHAIN_ID"
  | "ERR_TX_TYPE"
  | "ERR_EMPTY_OUTPUTS"
  | "ERR_BAD_GENESIS"
  | "ERR_BAD_WITNESS_COUNT"
  | "ERR_TOO_MANY_INPUTS"
  | "ERR_TOO_MANY_OUTPUTS"
  | "ERR_DUP_INPUT"
  | "ERR_ZERO_AMOUNT"
  | "ERR_TX_TOO_LARGE"
  | "ERR_UNKNOWN_OUTPOINT"
  | "ERR_ALREADY_SPENT"
  | "ERR_OWNER_HASH_MISMATCH"
  | "ERR_BAD_SIGNATURE"
  | "ERR_VALUE_MISMATCH"
  | "ERR_DUP_TX_ID"
  | "ERR_BAD_BLOCK_HEIGHT"
  | "ERR_BAD_PREV_BLOCK_HASH"
  | "ERR_BAD_BODY_HASH"
  | "ERR_BAD_BLOCK_SIG"
  | "ERR_BAD_BLOCK_TX_COUNT"
  | "ERR_BAD_TIMESTAMP"
  | "ERR_BAD_SEQUENCER_KEY"
  | "ERR_ASSET_ID_REQUIRED"
  | "ERR_ASSET_ID_FORBIDDEN"
  | "ERR_UNKNOWN_ASSET"
  | "ERR_DUP_ASSET_ID"
  | "ERR_ASSET_MISMATCH"
  | "ERR_BAD_MINT"
  | "ERR_BAD_BURN";

export interface ValidationError {
  code: RejectCode;
  message: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ValidationError };

export interface UtxoView {
  get(outPoint: OutPoint): UtxoRecord | undefined;
  has(outPoint: OutPoint): boolean;
}
