import { z } from "zod";

function numberString(defaultValue: string) {
  return z.string().regex(/^\d+$/u).default(defaultValue).transform((value) => Number(value));
}

function optionalEnvString() {
  return z.preprocess(
    (value) => (typeof value === "string" && value.trim().length === 0 ? undefined : value),
    z.string().min(1).optional(),
  );
}

export const onchainDbEnvSchema = z.object({
  ONCHAINDB_ENDPOINT: z.string().min(1),
  ONCHAINDB_APP_ID: z.string().min(1),
  ONCHAINDB_APP_KEY: optionalEnvString(),
  ONCHAINDB_USER_KEY: optionalEnvString(),
  ONCHAINDB_TIMEOUT_MS: numberString("30000"),
});

export type OnchainDbEnv = z.infer<typeof onchainDbEnvSchema>;

export interface OnchainDbConnectionConfig {
  endpoint: string;
  appId: string;
  appKey?: string;
  userKey?: string;
  timeout: number;
}

export function loadOnchainDbConfig(envSource: Record<string, string | undefined>): OnchainDbConnectionConfig {
  const env = onchainDbEnvSchema.parse(envSource);
  return {
    endpoint: env.ONCHAINDB_ENDPOINT,
    appId: env.ONCHAINDB_APP_ID,
    ...(env.ONCHAINDB_APP_KEY ? { appKey: env.ONCHAINDB_APP_KEY } : {}),
    ...(env.ONCHAINDB_USER_KEY ? { userKey: env.ONCHAINDB_USER_KEY } : {}),
    timeout: env.ONCHAINDB_TIMEOUT_MS,
  };
}
