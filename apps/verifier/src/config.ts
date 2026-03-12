import { fromHex, makeEmptyReplayState, type ChainConfig } from "@worker-chain/core";
import { loadOnchainDbConfig } from "@worker-chain/publisher";
import { z } from "zod";

function bigintString(defaultValue: string) {
  return z.string().regex(/^\d+$/u).default(defaultValue).transform((value) => BigInt(value));
}

function numberString(defaultValue: string) {
  return z.string().regex(/^\d+$/u).default(defaultValue).transform((value) => Number(value));
}

function optionalEnvString() {
  return z.preprocess(
    (value) => (typeof value === "string" && value.trim().length === 0 ? undefined : value),
    z.string().min(1).optional(),
  );
}

const verifierEnvSchema = z.object({
  VERIFIER_DATABASE_URL: z.string().min(1),
  CHAIN_ID: z.string().min(1),
  CHAIN_VERSION: z.enum(["1", "2"]).default("1").transform((value) => Number(value) as 1 | 2),
  GENESIS_SUPPLY: bigintString("0"),
  SEQUENCER_PUBLIC_KEY_HEX: z.string().regex(/^[0-9a-f]{64}$/u),
  MAX_INPUTS: numberString("128"),
  MAX_OUTPUTS: numberString("128"),
  MAX_TX_BYTES: numberString("65536"),
  MAX_FUTURE_SKEW_MS: bigintString("30000"),
  VERIFY_INTERVAL_MS: numberString("1000"),
  VERIFIER_REBUILD_ON_START: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  ONCHAINDB_ENDPOINT: z.string().min(1),
  ONCHAINDB_APP_ID: z.string().min(1),
  ONCHAINDB_APP_KEY: optionalEnvString(),
  ONCHAINDB_USER_KEY: optionalEnvString(),
  ONCHAINDB_TIMEOUT_MS: z.string().regex(/^\d+$/u).default("30000"),
});

export function loadVerifierConfig(envSource: Record<string, string | undefined>) {
  const env = verifierEnvSchema.parse(envSource);
  const chainConfig: ChainConfig = {
    chainId: env.CHAIN_ID,
    version: env.CHAIN_VERSION,
    genesisSupply: env.GENESIS_SUPPLY,
    sequencerPubkey: fromHex(env.SEQUENCER_PUBLIC_KEY_HEX),
    maxInputs: env.MAX_INPUTS,
    maxOutputs: env.MAX_OUTPUTS,
    maxTxBytes: env.MAX_TX_BYTES,
    maxFutureSkewMs: env.MAX_FUTURE_SKEW_MS,
  };
  return {
    env,
    chainConfig,
    onchainDb: loadOnchainDbConfig(envSource),
    initialState: makeEmptyReplayState(),
  };
}
