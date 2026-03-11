import {
  LOCK_P2PKH_ED25519,
  PROTOCOL_VERSION,
  PROTOCOL_V2_VERSION,
  type BlockHeader,
  type ProtocolVersion,
  type SignedTransaction,
  type TransactionBody,
  type TxType,
  type TxWitness,
} from "./types.js";
import {
  ByteReader,
  asBytes32,
  concatBytes,
  encodeString,
  encodeU8,
  encodeU32,
  encodeU64,
} from "./utils.js";

function txTypeCode(txType: TxType): number {
  switch (txType) {
    case "genesis":
      return 0;
    case "transfer":
      return 1;
    case "asset_create":
      return 2;
    case "mint":
      return 3;
    case "burn":
      return 4;
    default:
      throw new Error(`unsupported tx type: ${String(txType)}`);
  }
}

function decodeTxType(code: number): TxType {
  switch (code) {
    case 0:
      return "genesis";
    case 1:
      return "transfer";
    case 2:
      return "asset_create";
    case 3:
      return "mint";
    case 4:
      return "burn";
    default:
      throw new Error(`unsupported tx type code: ${code}`);
  }
}

function encodeOutput(version: ProtocolVersion, output: TransactionBody["outputs"][number]): Uint8Array {
  if (output.lockType !== LOCK_P2PKH_ED25519) {
    throw new Error(`unsupported lock type: ${output.lockType}`);
  }
  if (version === PROTOCOL_VERSION) {
    if (output.assetId) {
      throw new Error("v1 outputs must not include assetId");
    }
    return concatBytes(
      encodeU64(output.amount),
      encodeU8(output.lockType),
      output.ownerPubkeyHash,
    );
  }
  if (!output.assetId) {
    throw new Error("v2 outputs must include assetId");
  }
  return concatBytes(
    output.assetId,
    encodeU64(output.amount),
    encodeU8(output.lockType),
    output.ownerPubkeyHash,
  );
}

export function encodeTxBody(tx: TransactionBody): Uint8Array {
  const inputs = tx.inputs.map((input) => concatBytes(input.txId, encodeU32(input.outputIndex)));
  const outputs = tx.outputs.map((output) => encodeOutput(tx.version, output));
  return concatBytes(
    encodeU8(tx.version),
    encodeString(tx.chainId),
    encodeU8(txTypeCode(tx.txType)),
    encodeU32(tx.inputs.length),
    ...inputs,
    encodeU32(tx.outputs.length),
    ...outputs,
  );
}

export function encodeTxWitnesses(witnesses: readonly TxWitness[]): Uint8Array {
  const parts = witnesses.map((witness) => concatBytes(witness.pubkey, witness.signature));
  return concatBytes(encodeU32(witnesses.length), ...parts);
}

export function encodeSignedTransaction(tx: SignedTransaction): Uint8Array {
  return concatBytes(encodeTxBody(tx), encodeTxWitnesses(tx.witnesses));
}

export function encodeBlockHeader(header: BlockHeader): Uint8Array {
  return concatBytes(
    encodeU8(header.version),
    encodeString(header.chainId),
    encodeU64(header.height),
    header.prevBlockHash,
    encodeU64(header.timestampMs),
    encodeU32(header.txCount),
    header.bodyHash,
    header.sequencerPubkey,
  );
}

function decodeOutput(version: ProtocolVersion, reader: ByteReader) {
  if (version === PROTOCOL_VERSION) {
    return {
      amount: reader.readU64(),
      lockType: reader.readU8() as 1,
      ownerPubkeyHash: asBytes32(reader.readBytes(32), "ownerPubkeyHash"),
    };
  }
  if (version === PROTOCOL_V2_VERSION) {
    return {
      assetId: asBytes32(reader.readBytes(32), "assetId"),
      amount: reader.readU64(),
      lockType: reader.readU8() as 1,
      ownerPubkeyHash: asBytes32(reader.readBytes(32), "ownerPubkeyHash"),
    };
  }
  throw new Error(`unsupported transaction version: ${version}`);
}

export function decodeSignedTransaction(bytes: Uint8Array): SignedTransaction {
  const reader = new ByteReader(bytes);
  const version = reader.readU8() as ProtocolVersion;
  if (version !== PROTOCOL_VERSION && version !== PROTOCOL_V2_VERSION) {
    throw new Error(`unsupported transaction version: ${version}`);
  }
  const chainId = reader.readString();
  const txType = decodeTxType(reader.readU8());
  const inputCount = reader.readU32();
  const inputs = Array.from({ length: inputCount }, () => ({
    txId: asBytes32(reader.readBytes(32), "prevTxId"),
    outputIndex: reader.readU32(),
  }));
  const outputCount = reader.readU32();
  const outputs = Array.from({ length: outputCount }, () => decodeOutput(version, reader));
  const witnessCount = reader.readU32();
  const witnesses = Array.from({ length: witnessCount }, () => ({
    pubkey: asBytes32(reader.readBytes(32), "pubkey"),
    signature: reader.readBytes(64),
  }));
  reader.ensureFullyConsumed();
  return {
    version,
    chainId,
    txType,
    inputs,
    outputs,
    witnesses,
  };
}
