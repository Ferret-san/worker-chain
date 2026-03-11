import "dotenv/config";

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  LOCK_P2PKH_ED25519,
  computeBlockBodyHash,
  computeBlockHash,
  computeTxId,
  encodeSignedTransaction,
  getPublicKey,
  hashOwnerPubkey,
  signBlock,
  toHex,
  type Block,
  type SignedTransaction,
} from "@worker-chain/core";
import { z } from "zod";

import { serializeBlockRecord } from "../apps/sequencer-api/src/snapshot.js";
import { defaultHttpBaseUrl, hasFlag, optionalArg, parseCliArgs, requireArg } from "./cli.js";

const allocationSchema = z
  .object({
    amount: z.string().regex(/^\d+$/u).transform((value) => BigInt(value)),
    ownerPubkeyHashHex: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    pubkeyHex: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  })
  .refine((value) => Boolean(value.ownerPubkeyHashHex || value.pubkeyHex), {
    message: "each allocation requires ownerPubkeyHashHex or pubkeyHex",
  });

const allocationsFileSchema = z.array(allocationSchema).min(1);

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, "hex"));
}

function ownerHashForAllocation(allocation: z.infer<typeof allocationSchema>): Uint8Array {
  if (allocation.ownerPubkeyHashHex) {
    return hexToBytes(allocation.ownerPubkeyHashHex);
  }
  return hashOwnerPubkey(hexToBytes(allocation.pubkeyHex!));
}

export async function buildGenesisArtifacts(options: {
  chainId: string;
  sequencerPublicKeyHex: string;
  sequencerPrivateKeyHex: string;
  allocationsPath: string;
  timestampMs?: bigint;
}) {
  const allocationsJson = JSON.parse(await readFile(options.allocationsPath, "utf8"));
  const allocations = allocationsFileSchema.parse(allocationsJson);
  const sequencerPrivateKey = hexToBytes(options.sequencerPrivateKeyHex);
  const sequencerPubkey = hexToBytes(options.sequencerPublicKeyHex);
  const derivedPubkey = getPublicKey(sequencerPrivateKey);
  if (Buffer.compare(Buffer.from(sequencerPubkey), Buffer.from(derivedPubkey)) !== 0) {
    throw new Error("sequencer public key does not match provided private key");
  }
  const genesisSupply = allocations.reduce((sum, allocation) => sum + allocation.amount, 0n);
  const genesisTx: SignedTransaction = {
    version: 1,
    chainId: options.chainId,
    txType: "genesis",
    inputs: [],
    outputs: allocations.map((allocation) => ({
      amount: allocation.amount,
      ownerPubkeyHash: ownerHashForAllocation(allocation),
      lockType: LOCK_P2PKH_ED25519,
    })),
    witnesses: [],
  };
  const txId = computeTxId(genesisTx);
  const blockHeader = {
    version: 1 as const,
    chainId: options.chainId,
    height: 0n,
    prevBlockHash: new Uint8Array(32),
    timestampMs: options.timestampMs ?? BigInt(Date.now()),
    txCount: 1,
    bodyHash: computeBlockBodyHash([txId]),
    sequencerPubkey,
  };
  const block: Block = {
    header: blockHeader,
    txs: [genesisTx],
    blockHash: computeBlockHash(blockHeader),
    sequencerSignature: signBlock(blockHeader, sequencerPrivateKey),
  };
  return {
    block,
    genesisSupply,
    bootstrapPayload: {
      ok: true,
      block: serializeBlockRecord(block),
      txId: toHex(txId),
      genesisSupply: genesisSupply.toString(),
      rawGenesisTxHex: toHex(encodeSignedTransaction(genesisTx)),
    },
  };
}

async function bootstrapWorker(options: {
  sequencerApiBaseUrl: string;
  adminToken: string;
  bootstrapPayload: { block: ReturnType<typeof serializeBlockRecord> };
  ifEmpty: boolean;
}): Promise<void> {
  if (options.ifEmpty) {
    const health = await fetch(`${options.sequencerApiBaseUrl}/healthz`);
    if (health.ok) {
      const data = (await health.json()) as { height?: string };
      if (data.height && BigInt(data.height) >= 0n) {
        console.log("sequencer already initialized; skipping genesis bootstrap because --if-empty was set");
        return;
      }
    }
  }

  const response = await fetch(`${options.sequencerApiBaseUrl}/admin/bootstrap`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-admin-token": options.adminToken,
    },
    body: JSON.stringify({ block: options.bootstrapPayload.block }),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(body.error?.message ?? `bootstrap failed with ${response.status}`);
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const chainId = requireArg(args, "chain-id", process.env.CHAIN_ID);
  const sequencerPublicKeyHex = requireArg(
    args,
    "sequencer-public-key",
    process.env.SEQUENCER_PUBLIC_KEY_HEX,
  );
  const sequencerPrivateKeyHex = requireArg(
    args,
    "sequencer-private-key",
    process.env.SEQUENCER_PRIVATE_KEY_HEX,
  );
  const allocationsPath = requireArg(args, "allocations");
  const outDir = resolve(optionalArg(args, "out-dir", "./genesis-artifacts")!);
  const seedIfEmpty = hasFlag(args, "if-empty");
  const timestampMsValue = optionalArg(args, "timestamp-ms");
  const timestampMs = timestampMsValue ? BigInt(timestampMsValue) : undefined;
  const adminToken = optionalArg(args, "admin-token", process.env.ADMIN_TOKEN);
  const sequencerApiBaseUrl = optionalArg(
    args,
    "sequencer-api",
    defaultHttpBaseUrl(process.env.SEQUENCER_PORT, 3000),
  )!;
  const bootstrap = hasFlag(args, "bootstrap");
  const artifacts = await buildGenesisArtifacts({
    chainId,
    sequencerPublicKeyHex,
    sequencerPrivateKeyHex,
    allocationsPath: resolve(allocationsPath),
    ...(timestampMs !== undefined ? { timestampMs } : {}),
  });

  await mkdir(outDir, { recursive: true });
  const blockJsonPath = join(outDir, "genesis-bootstrap.json");
  await writeFile(
    blockJsonPath,
    JSON.stringify(
      {
        ...artifacts.bootstrapPayload,
      },
      null,
      2,
    ),
  );

  if (bootstrap) {
    if (!adminToken) {
      throw new Error("--bootstrap requires --admin-token or ADMIN_TOKEN");
    }
    await bootstrapWorker({
      sequencerApiBaseUrl,
      adminToken,
      bootstrapPayload: { block: artifacts.bootstrapPayload.block },
      ifEmpty: seedIfEmpty,
    });
  }

  console.log(`genesis supply: ${artifacts.genesisSupply.toString()}`);
  console.log(`wrote ${blockJsonPath}`);
  if (bootstrap) {
    console.log(`bootstrapped ${sequencerApiBaseUrl}/admin/bootstrap`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
