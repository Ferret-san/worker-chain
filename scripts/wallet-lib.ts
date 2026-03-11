import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  LOCK_P2PKH_ED25519,
  PROTOCOL_VERSION,
  PROTOCOL_V2_VERSION,
  computeTxId,
  encodeSignedTransaction,
  fromHex,
  getPublicKey,
  hashOwnerPubkey,
  signTransactionInput,
  toHex,
  type ProtocolVersion,
  type SignedTransaction,
  type TransactionBody,
} from "@worker-chain/core";

export interface WalletFile {
  privateKeyHex: string;
  publicKeyHex: string;
  ownerPubkeyHashHex: string;
}

export interface OwnerUtxo {
  txId: string;
  outputIndex: number;
  amount: string;
  ownerPubkeyHash: string;
  createdInBlockHeight: string;
  assetId?: string;
}

export interface CreatedTransfer {
  tx: SignedTransaction;
  txIdHex: string;
  rawTxHex: string;
  selectedInputAmount: string;
  selectedInputs: OwnerUtxo[];
  changeAmount: string;
}

export interface AssetOutputPlan {
  amount: bigint;
  ownerPubkeyHashHex: string;
}

export function createWallet(privateKeyHex?: string): WalletFile {
  const privateKey = privateKeyHex ? fromHex(privateKeyHex) : randomBytes(32);
  if (privateKey.length !== 32) {
    throw new Error("private key must be 32 bytes");
  }
  const publicKey = getPublicKey(privateKey);
  return {
    privateKeyHex: toHex(privateKey),
    publicKeyHex: toHex(publicKey),
    ownerPubkeyHashHex: toHex(hashOwnerPubkey(publicKey)),
  };
}

export async function loadWallet(filePath: string): Promise<WalletFile> {
  const raw = await readFile(resolve(filePath), "utf8");
  const parsed = JSON.parse(raw) as Partial<WalletFile>;
  if (!parsed.privateKeyHex || !parsed.publicKeyHex || !parsed.ownerPubkeyHashHex) {
    throw new Error(`wallet file is missing required fields: ${filePath}`);
  }
  return {
    privateKeyHex: parsed.privateKeyHex,
    publicKeyHex: parsed.publicKeyHex,
    ownerPubkeyHashHex: parsed.ownerPubkeyHashHex,
  };
}

export async function writeWallet(filePath: string, wallet: WalletFile): Promise<void> {
  const resolved = resolve(filePath);
  await mkdir(dirname(resolved), { recursive: true });
  await writeFile(resolved, `${JSON.stringify(wallet, null, 2)}\n`);
}

export async function fetchJson(url: string, init?: RequestInit): Promise<any> {
  const response = await fetch(url, init);
  const data = (await response.json().catch(() => ({}))) as any;
  if (!response.ok) {
    throw new Error(JSON.stringify(data));
  }
  return data;
}

export async function getOwnerUtxos(queryApiBaseUrl: string, ownerPubkeyHashHex: string): Promise<OwnerUtxo[]> {
  const response = await fetchJson(`${queryApiBaseUrl}/v1/owners/${ownerPubkeyHashHex}/utxos`);
  return response.utxos as OwnerUtxo[];
}

export async function getOwnerAssetUtxos(
  queryApiBaseUrl: string,
  ownerPubkeyHashHex: string,
  assetIdHex: string,
): Promise<OwnerUtxo[]> {
  const response = await fetchJson(
    `${queryApiBaseUrl}/v2/owners/${ownerPubkeyHashHex}/assets/${assetIdHex}/utxos`,
  );
  return response.utxos as OwnerUtxo[];
}

export async function getOwnerBalance(queryApiBaseUrl: string, ownerPubkeyHashHex: string): Promise<string> {
  const response = await fetchJson(`${queryApiBaseUrl}/v1/owners/${ownerPubkeyHashHex}/balance`);
  return response.balance as string;
}

export async function getOwnerAssetBalance(
  queryApiBaseUrl: string,
  ownerPubkeyHashHex: string,
  assetIdHex: string,
): Promise<string> {
  const response = await fetchJson(
    `${queryApiBaseUrl}/v2/owners/${ownerPubkeyHashHex}/assets/${assetIdHex}/balance`,
  );
  return response.balance as string;
}

export async function listOwnerAssetBalances(
  queryApiBaseUrl: string,
  ownerPubkeyHashHex: string,
): Promise<Array<{ assetId: string; balance: string }>> {
  const response = await fetchJson(`${queryApiBaseUrl}/v2/owners/${ownerPubkeyHashHex}/balances`);
  return response.balances as Array<{ assetId: string; balance: string }>;
}

export function resolveRecipientOwnerHashHex(options: {
  toOwnerPubkeyHashHex?: string;
  toWallet?: WalletFile;
  toPublicKeyHex?: string;
}): string {
  if (options.toOwnerPubkeyHashHex) {
    return options.toOwnerPubkeyHashHex;
  }
  if (options.toWallet) {
    return options.toWallet.ownerPubkeyHashHex;
  }
  if (options.toPublicKeyHex) {
    return toHex(hashOwnerPubkey(fromHex(options.toPublicKeyHex)));
  }
  throw new Error("recipient requires --to-owner, --to-wallet, or --to-pubkey");
}

export function createTransferFromUtxos(options: {
  version?: ProtocolVersion;
  chainId: string;
  senderWallet: WalletFile;
  recipientOwnerPubkeyHashHex: string;
  amount: bigint;
  utxos: readonly OwnerUtxo[];
  assetIdHex?: string;
}): CreatedTransfer {
  const version = options.version ?? PROTOCOL_VERSION;
  const selectedInputs: OwnerUtxo[] = [];
  let inputAmount = 0n;
  for (const utxo of options.utxos) {
    selectedInputs.push(utxo);
    inputAmount += BigInt(utxo.amount);
    if (inputAmount >= options.amount) {
      break;
    }
  }
  if (inputAmount < options.amount) {
    throw new Error(
      `insufficient balance: need ${options.amount.toString()}, have ${inputAmount.toString()}`,
    );
  }
  if (version === PROTOCOL_V2_VERSION && !options.assetIdHex) {
    throw new Error("v2 transfers require assetIdHex");
  }

  const outputs = [
    {
      amount: options.amount,
      ownerPubkeyHash: fromHex(options.recipientOwnerPubkeyHashHex),
      lockType: LOCK_P2PKH_ED25519,
      ...(options.assetIdHex ? { assetId: fromHex(options.assetIdHex) } : {}),
    },
  ];
  const changeAmount = inputAmount - options.amount;
  if (changeAmount > 0n) {
    outputs.push({
      amount: changeAmount,
      ownerPubkeyHash: fromHex(options.senderWallet.ownerPubkeyHashHex),
      lockType: LOCK_P2PKH_ED25519,
      ...(options.assetIdHex ? { assetId: fromHex(options.assetIdHex) } : {}),
    });
  }

  const txBody: TransactionBody = {
    version,
    chainId: options.chainId,
    txType: "transfer",
    inputs: selectedInputs.map((utxo) => ({
      txId: fromHex(utxo.txId),
      outputIndex: utxo.outputIndex,
    })),
    outputs,
  };

  const privateKey = fromHex(options.senderWallet.privateKeyHex);
  const pubkey = fromHex(options.senderWallet.publicKeyHex);
  const tx: SignedTransaction = {
    ...txBody,
    witnesses: txBody.inputs.map((_, inputIndex) => ({
      pubkey,
      signature: signTransactionInput(txBody, inputIndex, privateKey),
    })),
  };

  return {
    tx,
    txIdHex: toHex(computeTxId(txBody)),
    rawTxHex: toHex(encodeSignedTransaction(tx)),
    selectedInputAmount: inputAmount.toString(),
    selectedInputs,
    changeAmount: changeAmount.toString(),
  };
}

export function createBurnFromUtxos(options: {
  chainId: string;
  senderWallet: WalletFile;
  amount: bigint;
  utxos: readonly OwnerUtxo[];
  assetIdHex: string;
}): CreatedTransfer {
  const selectedInputs: OwnerUtxo[] = [];
  let inputAmount = 0n;
  for (const utxo of options.utxos) {
    selectedInputs.push(utxo);
    inputAmount += BigInt(utxo.amount);
    if (inputAmount >= options.amount) {
      break;
    }
  }
  if (inputAmount < options.amount) {
    throw new Error(
      `insufficient balance: need ${options.amount.toString()}, have ${inputAmount.toString()}`,
    );
  }

  const changeAmount = inputAmount - options.amount;
  const outputs =
    changeAmount > 0n
      ? [
          {
            amount: changeAmount,
            ownerPubkeyHash: fromHex(options.senderWallet.ownerPubkeyHashHex),
            lockType: LOCK_P2PKH_ED25519,
            assetId: fromHex(options.assetIdHex),
          },
        ]
      : [];

  const txBody: TransactionBody = {
    version: PROTOCOL_V2_VERSION,
    chainId: options.chainId,
    txType: "burn",
    inputs: selectedInputs.map((utxo) => ({
      txId: fromHex(utxo.txId),
      outputIndex: utxo.outputIndex,
    })),
    outputs,
  };

  const privateKey = fromHex(options.senderWallet.privateKeyHex);
  const pubkey = fromHex(options.senderWallet.publicKeyHex);
  const tx: SignedTransaction = {
    ...txBody,
    witnesses: txBody.inputs.map((_, inputIndex) => ({
      pubkey,
      signature: signTransactionInput(txBody, inputIndex, privateKey),
    })),
  };

  return {
    tx,
    txIdHex: toHex(computeTxId(txBody)),
    rawTxHex: toHex(encodeSignedTransaction(tx)),
    selectedInputAmount: inputAmount.toString(),
    selectedInputs,
    changeAmount: changeAmount.toString(),
  };
}

function buildAssetOutputs(assetIdHex: string, outputs: readonly AssetOutputPlan[]) {
  if (outputs.length === 0) {
    throw new Error("asset transaction requires at least one output");
  }
  return outputs.map((output) => ({
    amount: output.amount,
    ownerPubkeyHash: fromHex(output.ownerPubkeyHashHex),
    lockType: LOCK_P2PKH_ED25519,
    assetId: fromHex(assetIdHex),
  }));
}

export function createAssetCreateTransaction(options: {
  chainId: string;
  assetIdHex: string;
  outputs: readonly AssetOutputPlan[];
}): CreatedTransfer {
  const txBody: TransactionBody = {
    version: PROTOCOL_V2_VERSION,
    chainId: options.chainId,
    txType: "asset_create",
    inputs: [],
    outputs: buildAssetOutputs(options.assetIdHex, options.outputs),
  };
  const tx: SignedTransaction = { ...txBody, witnesses: [] };
  return {
    tx,
    txIdHex: toHex(computeTxId(txBody)),
    rawTxHex: toHex(encodeSignedTransaction(tx)),
    selectedInputAmount: "0",
    selectedInputs: [],
    changeAmount: "0",
  };
}

export function createMintTransaction(options: {
  chainId: string;
  assetIdHex: string;
  outputs: readonly AssetOutputPlan[];
}): CreatedTransfer {
  const txBody: TransactionBody = {
    version: PROTOCOL_V2_VERSION,
    chainId: options.chainId,
    txType: "mint",
    inputs: [],
    outputs: buildAssetOutputs(options.assetIdHex, options.outputs),
  };
  const tx: SignedTransaction = { ...txBody, witnesses: [] };
  return {
    tx,
    txIdHex: toHex(computeTxId(txBody)),
    rawTxHex: toHex(encodeSignedTransaction(tx)),
    selectedInputAmount: "0",
    selectedInputs: [],
    changeAmount: "0",
  };
}
