import { loadOnchainDbConfig, type OnchainDbConnectionConfig } from "@worker-chain/publisher";
import { z } from "zod";

import type { DurableObjectNamespaceLike } from "./runtime-types.js";
import { NATIVE_PAYMENT_ASSET } from "./types.js";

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

function optionalHex32String() {
  return z.preprocess(
    (value) => (typeof value === "string" && value.trim().length === 0 ? undefined : value),
    z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  );
}

const gatewayEnvSchema = z.object({
  QUERY_API_BASE_URL: z.string().url(),
  CHAIN_VERSION: z.enum(["1", "2"]).default("2").transform((value) => Number(value) as 1 | 2),
  PAYMENT_TREASURY_OWNER_PUBKEY_HASH: z.string().regex(/^[0-9a-f]{64}$/u),
  PAYMENT_ASSET_ID: optionalHex32String(),
  PAYMENT_PRICE_UNITS: bigintString("100"),
  QUOTE_TTL_MS: numberString("60000"),
  ONCHAINDB_ENDPOINT: z.string().min(1),
  ONCHAINDB_APP_ID: z.string().min(1),
  ONCHAINDB_APP_KEY: optionalEnvString(),
  ONCHAINDB_USER_KEY: optionalEnvString(),
  ONCHAINDB_TIMEOUT_MS: numberString("30000"),
});

export interface X402GatewayBindings {
  QUOTE_STORE_DO: DurableObjectNamespaceLike;
  QUERY_API_BASE_URL: string;
  CHAIN_VERSION?: string;
  PAYMENT_TREASURY_OWNER_PUBKEY_HASH: string;
  PAYMENT_ASSET_ID?: string;
  PAYMENT_PRICE_UNITS?: string;
  QUOTE_TTL_MS?: string;
  ONCHAINDB_ENDPOINT: string;
  ONCHAINDB_APP_ID: string;
  ONCHAINDB_APP_KEY?: string;
  ONCHAINDB_USER_KEY?: string;
  ONCHAINDB_TIMEOUT_MS?: string;
}

export interface PaymentRuntimeConfig {
  chainVersion: 1 | 2;
  treasuryOwnerPubkeyHash: string;
  asset: string;
  priceUnits: bigint;
  quoteTtlMs: number;
  network: string;
}

export interface LoadedX402GatewayConfig {
  env: z.infer<typeof gatewayEnvSchema>;
  queryApiBaseUrl: string;
  onchainDb: OnchainDbConnectionConfig;
  payment: PaymentRuntimeConfig;
}

export function loadX402GatewayConfig(envSource: Record<string, unknown>): LoadedX402GatewayConfig {
  const env = gatewayEnvSchema.parse(envSource);
  if (env.PAYMENT_ASSET_ID && env.CHAIN_VERSION !== 2) {
    throw new Error("PAYMENT_ASSET_ID requires CHAIN_VERSION=2");
  }
  const asset = env.PAYMENT_ASSET_ID ?? NATIVE_PAYMENT_ASSET;
  return {
    env,
    queryApiBaseUrl: env.QUERY_API_BASE_URL.replace(/\/+$/u, ""),
    onchainDb: loadOnchainDbConfig(envSource as Record<string, string | undefined>),
    payment: {
      chainVersion: env.CHAIN_VERSION,
      treasuryOwnerPubkeyHash: env.PAYMENT_TREASURY_OWNER_PUBKEY_HASH,
      asset,
      priceUnits: env.PAYMENT_PRICE_UNITS,
      quoteTtlMs: env.QUOTE_TTL_MS,
      network: `worker-chain-v${env.CHAIN_VERSION}`,
    },
  };
}
