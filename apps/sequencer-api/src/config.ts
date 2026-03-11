import { fromHex, getPublicKey, toHex, type ChainConfig } from "@worker-chain/core";
import { loadOnchainDbConfig, type OnchainDbConnectionConfig } from "@worker-chain/publisher";
import { z } from "zod";

import type { DurableObjectNamespaceLike } from "./runtime-types.js";

function bigintString(defaultValue: string) {
  return z.string().regex(/^\d+$/u).default(defaultValue).transform((value) => BigInt(value));
}

function numberString(defaultValue: string) {
  return z.string().regex(/^\d+$/u).default(defaultValue).transform((value) => Number(value));
}

const sequencerEnvSchema = z.object({
  CHAIN_ID: z.string().min(1),
  CHAIN_VERSION: z.enum(["1", "2"]).default("1").transform((value) => Number(value) as 1 | 2),
  GENESIS_SUPPLY: bigintString("0"),
  SEQUENCER_PUBLIC_KEY_HEX: z.string().regex(/^[0-9a-f]{64}$/u),
  SEQUENCER_PRIVATE_KEY_HEX: z.string().regex(/^[0-9a-f]{64}$/u),
  ADMIN_TOKEN: z.string().min(1).default("dev-admin-token"),
  MAX_INPUTS: numberString("128"),
  MAX_OUTPUTS: numberString("128"),
  MAX_TX_BYTES: numberString("65536"),
  MAX_FUTURE_SKEW_MS: bigintString("30000"),
  BLOCK_INTERVAL_MS: numberString("0"),
  PUBLICATION_RETRY_MS: numberString("1000"),
});

export interface SequencerBindings {
  CHAIN_DO: DurableObjectNamespaceLike;
  CHAIN_ID: string;
  CHAIN_VERSION?: string;
  GENESIS_SUPPLY?: string;
  SEQUENCER_PUBLIC_KEY_HEX: string;
  SEQUENCER_PRIVATE_KEY_HEX: string;
  ADMIN_TOKEN?: string;
  MAX_INPUTS?: string;
  MAX_OUTPUTS?: string;
  MAX_TX_BYTES?: string;
  MAX_FUTURE_SKEW_MS?: string;
  BLOCK_INTERVAL_MS?: string;
  PUBLICATION_RETRY_MS?: string;
  ONCHAINDB_ENDPOINT: string;
  ONCHAINDB_APP_ID: string;
  ONCHAINDB_APP_KEY?: string;
  ONCHAINDB_USER_KEY?: string;
  ONCHAINDB_TIMEOUT_MS?: string;
}

export interface LoadedSequencerConfig {
  env: z.infer<typeof sequencerEnvSchema>;
  chainConfig: ChainConfig;
  onchainDb: OnchainDbConnectionConfig;
  sequencerPrivateKey: Uint8Array;
}

export function loadSequencerConfig(envSource: Record<string, unknown>): LoadedSequencerConfig {
  const env = sequencerEnvSchema.parse(envSource);
  const sequencerPrivateKey = fromHex(env.SEQUENCER_PRIVATE_KEY_HEX);
  const sequencerPubkey = fromHex(env.SEQUENCER_PUBLIC_KEY_HEX);
  const derivedPubkey = getPublicKey(sequencerPrivateKey);
  if (toHex(sequencerPubkey) !== toHex(derivedPubkey)) {
    throw new Error("SEQUENCER_PUBLIC_KEY_HEX does not match SEQUENCER_PRIVATE_KEY_HEX");
  }
  return {
    env,
    chainConfig: {
      chainId: env.CHAIN_ID,
      version: env.CHAIN_VERSION,
      genesisSupply: env.GENESIS_SUPPLY,
      sequencerPubkey,
      maxInputs: env.MAX_INPUTS,
      maxOutputs: env.MAX_OUTPUTS,
      maxTxBytes: env.MAX_TX_BYTES,
      maxFutureSkewMs: env.MAX_FUTURE_SKEW_MS,
    },
    onchainDb: loadOnchainDbConfig(envSource as Record<string, string | undefined>),
    sequencerPrivateKey,
  };
}
