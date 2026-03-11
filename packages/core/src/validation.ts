import * as ed25519 from "@noble/ed25519";

import {
  LOCK_P2PKH_ED25519,
  PROTOCOL_VERSION,
  PROTOCOL_V2_VERSION,
  type AssetRecord,
  type Block,
  type Bytes32,
  type ChainConfig,
  type ReplayState,
  type SignedTransaction,
  type TxOutput,
  type UtxoRecord,
  type UtxoView,
  type ValidationResult,
} from "./types.js";
import {
  computeBlockBodyHash,
  computeBlockHash,
  computeTxId,
  hashOwnerPubkey,
  txSigningMessage,
  verifyBlockSignature,
} from "./crypto.js";
import { encodeSignedTransaction } from "./codec.js";
import { bytesEqual, err, mapView, ok, outPointKey, toHex, ZERO32 } from "./utils.js";

interface AssetValueTotals {
  inputs: bigint;
  outputs: bigint;
}

function currentNowMs(config: ChainConfig): bigint {
  return config.nowMs ?? BigInt(Date.now());
}

function outputAssetKey(output: TxOutput): string | undefined {
  return output.assetId ? toHex(output.assetId) : undefined;
}

function assertAssetIdPresence(tx: SignedTransaction): ValidationResult<null> {
  for (const output of tx.outputs) {
    if (!output.assetId) {
      return err("ERR_ASSET_ID_REQUIRED", "v2 outputs must include assetId");
    }
  }
  return ok(null);
}

function assertNoAssetIds(tx: SignedTransaction): ValidationResult<null> {
  for (const output of tx.outputs) {
    if (output.assetId) {
      return err("ERR_ASSET_ID_FORBIDDEN", "v1 outputs must not include assetId");
    }
  }
  return ok(null);
}

function ensureSingleOutputAsset(tx: SignedTransaction): ValidationResult<Bytes32> {
  const firstAssetId = tx.outputs[0]?.assetId;
  if (!firstAssetId) {
    return err("ERR_ASSET_ID_REQUIRED", "transaction outputs must include assetId");
  }
  for (const output of tx.outputs) {
    if (!output.assetId || !bytesEqual(output.assetId, firstAssetId)) {
      return err("ERR_ASSET_MISMATCH", "transaction outputs must all use the same assetId");
    }
  }
  return ok(firstAssetId);
}

function sumOutputs(tx: SignedTransaction): bigint {
  let total = 0n;
  for (const output of tx.outputs) {
    total += output.amount;
  }
  return total;
}

function collectOutputTotals(tx: SignedTransaction): Map<string, bigint> {
  const totals = new Map<string, bigint>();
  for (const output of tx.outputs) {
    const key = outputAssetKey(output) ?? "__v1__";
    totals.set(key, (totals.get(key) ?? 0n) + output.amount);
  }
  return totals;
}

function isV2SupplyChange(tx: SignedTransaction): boolean {
  return tx.version === PROTOCOL_V2_VERSION && (tx.txType === "asset_create" || tx.txType === "mint");
}

export function validateTransactionSyntax(
  tx: SignedTransaction,
  config: ChainConfig,
): ValidationResult<Bytes32> {
  if (tx.version !== PROTOCOL_VERSION && tx.version !== PROTOCOL_V2_VERSION) {
    return err("ERR_VERSION", "transaction version must be 1 or 2");
  }
  if (tx.version !== config.version) {
    return err("ERR_VERSION", "transaction version must match config version");
  }
  if (tx.chainId !== config.chainId) {
    return err("ERR_CHAIN_ID", "transaction chainId does not match config");
  }

  const allowedTxTypes =
    tx.version === PROTOCOL_VERSION
      ? new Set(["genesis", "transfer"])
      : new Set(["transfer", "asset_create", "mint", "burn"]);
  if (!allowedTxTypes.has(tx.txType)) {
    return err("ERR_TX_TYPE", "unsupported transaction type for protocol version");
  }

  if (tx.inputs.length > config.maxInputs) {
    return err("ERR_TOO_MANY_INPUTS", "transaction exceeds max inputs");
  }
  if (tx.outputs.length > config.maxOutputs) {
    return err("ERR_TOO_MANY_OUTPUTS", "transaction exceeds max outputs");
  }

  if (tx.version === PROTOCOL_VERSION) {
    const noAssets = assertNoAssetIds(tx);
    if (!noAssets.ok) {
      return noAssets;
    }
    if (tx.outputs.length === 0) {
      return err("ERR_EMPTY_OUTPUTS", "transaction must have at least one output");
    }
    if (tx.txType === "genesis" && tx.inputs.length !== 0) {
      return err("ERR_BAD_GENESIS", "genesis transaction must not have inputs");
    }
    if (tx.txType === "transfer" && tx.inputs.length === 0) {
      return err("ERR_TX_TYPE", "transfer transaction must have at least one input");
    }
  } else {
    const withAssets = assertAssetIdPresence(tx);
    if (!withAssets.ok) {
      return withAssets;
    }
    switch (tx.txType) {
      case "asset_create":
      case "mint":
        if (tx.inputs.length !== 0) {
          return err("ERR_TX_TYPE", `${tx.txType} transactions must not have inputs`);
        }
        if (tx.outputs.length === 0) {
          return err("ERR_EMPTY_OUTPUTS", `${tx.txType} transactions must have outputs`);
        }
        break;
      case "burn":
        if (tx.inputs.length === 0) {
          return err("ERR_TX_TYPE", "burn transaction must have at least one input");
        }
        break;
      case "transfer":
        if (tx.inputs.length === 0 || tx.outputs.length === 0) {
          return err("ERR_TX_TYPE", "v2 transfer must have at least one input and output");
        }
        break;
      default:
        return err("ERR_TX_TYPE", "unsupported v2 transaction type");
    }
  }

  if (tx.witnesses.length !== tx.inputs.length) {
    return err("ERR_BAD_WITNESS_COUNT", "witness count must equal input count");
  }
  const seenInputs = new Set<string>();
  for (const input of tx.inputs) {
    const key = outPointKey(input);
    if (seenInputs.has(key)) {
      return err("ERR_DUP_INPUT", "duplicate input within transaction");
    }
    seenInputs.add(key);
  }
  for (const output of tx.outputs) {
    if (output.amount <= 0n) {
      return err("ERR_ZERO_AMOUNT", "output amount must be greater than zero");
    }
    if (output.lockType !== LOCK_P2PKH_ED25519) {
      return err("ERR_TX_TYPE", "unsupported lock type");
    }
  }

  const rawTx = encodeSignedTransaction(tx);
  if (rawTx.length > config.maxTxBytes) {
    return err("ERR_TX_TOO_LARGE", "transaction exceeds maxTxBytes");
  }
  return ok(computeTxId(tx));
}

function validateWitnessedInputs(
  tx: SignedTransaction,
  utxos: UtxoView,
  txId: Bytes32,
): ValidationResult<{ inputSum: bigint; inputTotals: Map<string, AssetValueTotals>; inputAssetKey?: string }> {
  let inputSum = 0n;
  const inputTotals = new Map<string, AssetValueTotals>();
  let singleAssetKey: string | undefined;

  for (let index = 0; index < tx.inputs.length; index += 1) {
    const input = tx.inputs[index]!;
    const witness = tx.witnesses[index]!;
    const utxo = utxos.get(input);
    if (!utxo) {
      return err("ERR_UNKNOWN_OUTPOINT", "input references unknown outpoint");
    }
    if (!bytesEqual(hashOwnerPubkey(witness.pubkey), utxo.ownerPubkeyHash)) {
      return err("ERR_OWNER_HASH_MISMATCH", "witness pubkey does not match owner hash");
    }
    if (!ed25519.verify(witness.signature, txSigningMessage(txId, index), witness.pubkey)) {
      return err("ERR_BAD_SIGNATURE", `invalid signature for input ${index}`);
    }

    inputSum += utxo.amount;
    const key = utxo.assetId ? toHex(utxo.assetId) : "__v1__";
    if (singleAssetKey === undefined) {
      singleAssetKey = key;
    } else if (singleAssetKey !== key && tx.txType === "burn") {
      return err("ERR_ASSET_MISMATCH", "burn inputs must all use the same assetId");
    }
    const totals = inputTotals.get(key) ?? { inputs: 0n, outputs: 0n };
    totals.inputs += utxo.amount;
    inputTotals.set(key, totals);
  }

  return ok({ inputSum, inputTotals, ...(singleAssetKey ? { inputAssetKey: singleAssetKey } : {}) });
}

function mergeOutputTotalsIntoAssetMap(
  outputTotals: Map<string, bigint>,
  totalsMap: Map<string, AssetValueTotals>,
): void {
  for (const [assetKey, amount] of outputTotals.entries()) {
    const totals = totalsMap.get(assetKey) ?? { inputs: 0n, outputs: 0n };
    totals.outputs += amount;
    totalsMap.set(assetKey, totals);
  }
}

export function validateTransactionAgainstState(
  tx: SignedTransaction,
  utxos: UtxoView,
  config: ChainConfig,
  state?: Pick<ReplayState, "assets" | "assetSupplies">,
): ValidationResult<Bytes32> {
  const syntax = validateTransactionSyntax(tx, config);
  if (!syntax.ok) {
    return syntax;
  }
  const txId = syntax.value;

  if (tx.version === PROTOCOL_VERSION) {
    if (tx.txType === "genesis") {
      if (sumOutputs(tx) !== config.genesisSupply) {
        return err("ERR_BAD_GENESIS", "genesis outputs must sum to configured genesis supply");
      }
      return ok(txId);
    }
    const validated = validateWitnessedInputs(tx, utxos, txId);
    if (!validated.ok) {
      return validated;
    }
    if (validated.value.inputSum !== sumOutputs(tx)) {
      return err("ERR_VALUE_MISMATCH", "input and output sums must match exactly");
    }
    return ok(txId);
  }

  const outputTotals = collectOutputTotals(tx);
  switch (tx.txType) {
    case "asset_create": {
      if (!state) {
        return err("ERR_UNKNOWN_ASSET", "asset state is required for v2 validation");
      }
      const singleAsset = ensureSingleOutputAsset(tx);
      if (!singleAsset.ok) {
        return singleAsset;
      }
      const assetKey = toHex(singleAsset.value);
      if (state.assets.has(assetKey)) {
        return err("ERR_DUP_ASSET_ID", "assetId already exists");
      }
      return ok(txId);
    }
    case "mint": {
      if (!state) {
        return err("ERR_UNKNOWN_ASSET", "asset state is required for v2 validation");
      }
      const singleAsset = ensureSingleOutputAsset(tx);
      if (!singleAsset.ok) {
        return singleAsset;
      }
      const assetKey = toHex(singleAsset.value);
      if (!state.assets.has(assetKey)) {
        return err("ERR_UNKNOWN_ASSET", "mint references unknown assetId");
      }
      return ok(txId);
    }
    case "burn": {
      if (!state) {
        return err("ERR_UNKNOWN_ASSET", "asset state is required for v2 validation");
      }
      const validated = validateWitnessedInputs(tx, utxos, txId);
      if (!validated.ok) {
        return validated;
      }
      const inputAssetKey = validated.value.inputAssetKey;
      if (!inputAssetKey || inputAssetKey === "__v1__") {
        return err("ERR_UNKNOWN_ASSET", "burn inputs must reference a v2 asset");
      }
      if (!state.assets.has(inputAssetKey)) {
        return err("ERR_UNKNOWN_ASSET", "burn references unknown assetId");
      }
      for (const assetKey of outputTotals.keys()) {
        if (assetKey !== inputAssetKey) {
          return err("ERR_ASSET_MISMATCH", "burn outputs must use the same assetId as inputs");
        }
      }
      const outputSum = [...outputTotals.values()].reduce((sum, amount) => sum + amount, 0n);
      const burnedAmount = validated.value.inputSum - outputSum;
      if (burnedAmount <= 0n) {
        return err("ERR_BAD_BURN", "burn amount must be greater than zero");
      }
      return ok(txId);
    }
    case "transfer": {
      const validated = validateWitnessedInputs(tx, utxos, txId);
      if (!validated.ok) {
        return validated;
      }
      mergeOutputTotalsIntoAssetMap(outputTotals, validated.value.inputTotals);
      for (const [assetKey, totals] of validated.value.inputTotals.entries()) {
        if (assetKey !== "__v1__" && state && !state.assets.has(assetKey)) {
          return err("ERR_UNKNOWN_ASSET", "transfer references unknown assetId");
        }
        if (totals.inputs !== totals.outputs) {
          return err(
            "ERR_VALUE_MISMATCH",
            `input and output sums must match for asset ${assetKey}`,
          );
        }
      }
      for (const assetKey of outputTotals.keys()) {
        if (!validated.value.inputTotals.has(assetKey)) {
          return err("ERR_VALUE_MISMATCH", `outputs include asset ${assetKey} without matching inputs`);
        }
      }
      return ok(txId);
    }
    default:
      return err("ERR_TX_TYPE", "unsupported v2 transaction type");
  }
}

function cloneReplayState(state: ReplayState): ReplayState {
  return {
    height: state.height,
    tipBlockHash: state.tipBlockHash,
    utxos: new Map(state.utxos),
    assets: new Map(state.assets),
    assetSupplies: new Map(state.assetSupplies),
    ...(state.lastTimestampMs !== undefined ? { lastTimestampMs: state.lastTimestampMs } : {}),
  };
}

export function applyTransaction(
  tx: SignedTransaction,
  utxos: Map<string, UtxoRecord>,
  blockHeight: bigint,
  config: ChainConfig,
  state?: Pick<ReplayState, "assets" | "assetSupplies">,
): ValidationResult<Bytes32> {
  const validation = validateTransactionAgainstState(tx, mapView(utxos), config, state);
  if (!validation.ok) {
    return validation;
  }
  const txId = validation.value;

  let burnAmount = 0n;
  let burnAssetKey: string | undefined;
  if (tx.txType !== "genesis" && tx.txType !== "asset_create" && tx.txType !== "mint") {
    for (const input of tx.inputs) {
      const utxo = utxos.get(outPointKey(input));
      if (!utxo) {
        return err("ERR_UNKNOWN_OUTPOINT", "input references unknown outpoint");
      }
      if (tx.txType === "burn") {
        burnAmount += utxo.amount;
        burnAssetKey = utxo.assetId ? toHex(utxo.assetId) : undefined;
      }
      utxos.delete(outPointKey(input));
    }
  }

  for (let outputIndex = 0; outputIndex < tx.outputs.length; outputIndex += 1) {
    const output = tx.outputs[outputIndex]!;
    const outPoint = { txId, outputIndex };
    utxos.set(outPointKey(outPoint), {
      outPoint,
      amount: output.amount,
      ownerPubkeyHash: output.ownerPubkeyHash,
      createdInBlockHeight: blockHeight,
      ...(output.assetId ? { assetId: output.assetId } : {}),
    });
  }

  if (tx.version === PROTOCOL_V2_VERSION && state) {
    if (tx.txType === "asset_create") {
      const assetId = tx.outputs[0]!.assetId!;
      const assetKey = toHex(assetId);
      const createdAsset: AssetRecord = {
        assetId,
        createdInTxId: txId,
        createdInBlockHeight: blockHeight,
      };
      state.assets.set(assetKey, createdAsset);
      state.assetSupplies.set(assetKey, (state.assetSupplies.get(assetKey) ?? 0n) + sumOutputs(tx));
    } else if (tx.txType === "mint") {
      const assetKey = toHex(tx.outputs[0]!.assetId!);
      state.assetSupplies.set(assetKey, (state.assetSupplies.get(assetKey) ?? 0n) + sumOutputs(tx));
    } else if (tx.txType === "burn") {
      const changeAmount = sumOutputs(tx);
      if (burnAssetKey) {
        state.assetSupplies.set(
          burnAssetKey,
          (state.assetSupplies.get(burnAssetKey) ?? 0n) - (burnAmount - changeAmount),
        );
      }
    }
  }

  return ok(txId);
}

export function validateAndApplyBlock(
  block: Block,
  state: ReplayState,
  config: ChainConfig,
): ValidationResult<ReplayState> {
  const expectedHeight = state.height + 1n;
  if (block.header.version !== PROTOCOL_VERSION && block.header.version !== PROTOCOL_V2_VERSION) {
    return err("ERR_VERSION", "block version must be 1 or 2");
  }
  if (block.header.version !== config.version) {
    return err("ERR_VERSION", "block version must match config version");
  }
  if (block.header.chainId !== config.chainId) {
    return err("ERR_CHAIN_ID", "block chainId does not match config");
  }
  if (block.header.height !== expectedHeight) {
    return err("ERR_BAD_BLOCK_HEIGHT", "block height does not extend current state");
  }
  if (!bytesEqual(block.header.prevBlockHash, state.tipBlockHash)) {
    return err("ERR_BAD_PREV_BLOCK_HASH", "block prevBlockHash does not match current tip");
  }
  if (!bytesEqual(block.header.sequencerPubkey, config.sequencerPubkey)) {
    return err("ERR_BAD_SEQUENCER_KEY", "block sequencer pubkey does not match config");
  }
  if (block.txs.length === 0 || block.header.txCount !== block.txs.length) {
    return err("ERR_BAD_BLOCK_TX_COUNT", "empty blocks or mismatched tx counts are invalid");
  }
  const previousTimestamp = state.lastTimestampMs ?? -1n;
  if (block.header.timestampMs < previousTimestamp) {
    return err("ERR_BAD_TIMESTAMP", "block timestamp must be monotonic");
  }
  if (block.header.timestampMs > currentNowMs(config) + config.maxFutureSkewMs) {
    return err("ERR_BAD_TIMESTAMP", "block timestamp exceeds max future skew");
  }

  const txIds: Bytes32[] = [];
  const seenTxIds = new Set<string>();
  for (const tx of block.txs) {
    const syntax = validateTransactionSyntax(tx, config);
    if (!syntax.ok) {
      return syntax;
    }
    const txId = syntax.value;
    const key = toHex(txId);
    if (seenTxIds.has(key)) {
      return err("ERR_DUP_TX_ID", "duplicate transaction id within block");
    }
    seenTxIds.add(key);
    txIds.push(txId);
  }

  const expectedBodyHash = computeBlockBodyHash(txIds);
  if (!bytesEqual(expectedBodyHash, block.header.bodyHash)) {
    return err("ERR_BAD_BODY_HASH", "block body hash does not match tx ids");
  }
  const computedBlockHash = computeBlockHash(block.header);
  if (!bytesEqual(computedBlockHash, block.blockHash)) {
    return err("ERR_BAD_BLOCK_SIG", "block hash field does not match header hash");
  }
  if (!verifyBlockSignature(computedBlockHash, block.sequencerSignature, block.header.sequencerPubkey)) {
    return err("ERR_BAD_BLOCK_SIG", "invalid block signature");
  }

  const workingState = cloneReplayState(state);
  const spentKeys = new Set<string>();
  for (let txIndex = 0; txIndex < block.txs.length; txIndex += 1) {
    const tx = block.txs[txIndex]!;
    if (config.version === PROTOCOL_VERSION) {
      const mustBeGenesis = expectedHeight === 0n && txIndex === 0;
      if (mustBeGenesis && tx.txType !== "genesis") {
        return err("ERR_BAD_GENESIS", "first transaction in genesis block must be genesis");
      }
      if (!mustBeGenesis && tx.txType === "genesis") {
        return err("ERR_BAD_GENESIS", "genesis is only allowed at height 0 tx index 0");
      }
    } else if (tx.txType === "genesis") {
      return err("ERR_TX_TYPE", "v2 blocks must not contain v1 genesis transactions");
    }

    if (tx.txType !== "genesis" && tx.txType !== "asset_create" && tx.txType !== "mint") {
      for (const input of tx.inputs) {
        const key = outPointKey(input);
        if (!workingState.utxos.has(key) && spentKeys.has(key)) {
          return err("ERR_ALREADY_SPENT", "input references an already spent outpoint");
        }
      }
    }

    const applied = applyTransaction(tx, workingState.utxos, expectedHeight, config, workingState);
    if (!applied.ok) {
      return applied;
    }
    if (tx.txType !== "genesis" && tx.txType !== "asset_create" && tx.txType !== "mint") {
      for (const input of tx.inputs) {
        spentKeys.add(outPointKey(input));
      }
    }
  }

  return ok({
    height: expectedHeight,
    tipBlockHash: computedBlockHash,
    utxos: workingState.utxos,
    assets: workingState.assets,
    assetSupplies: workingState.assetSupplies,
    lastTimestampMs: block.header.timestampMs,
  });
}

export function makeEmptyReplayState(): ReplayState {
  return {
    height: -1n,
    tipBlockHash: ZERO32,
    utxos: new Map(),
    assets: new Map(),
    assetSupplies: new Map(),
    lastTimestampMs: -1n,
  };
}

export function isSupplyChangingTransaction(tx: SignedTransaction): boolean {
  return isV2SupplyChange(tx);
}
