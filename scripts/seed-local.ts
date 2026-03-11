import "dotenv/config";

import { defaultHttpBaseUrl, optionalArg, parseCliArgs, requireArg } from "./cli.js";
import { buildGenesisArtifacts } from "./create-genesis.js";

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const version = optionalArg(args, "version", process.env.CHAIN_VERSION ?? "1");
  const sequencerApiBaseUrl =
    optionalArg(args, "sequencer-api", defaultHttpBaseUrl(process.env.SEQUENCER_PORT, 3000))!;

  const health = await fetch(`${sequencerApiBaseUrl}/healthz`);
  const healthJson = (await health.json().catch(() => ({}))) as { height?: string };
  if (health.ok && healthJson.height && BigInt(healthJson.height) >= 0n) {
    console.log("sequencer already initialized; skipping local seed");
    return;
  }

  if (version === "2") {
    console.log("CHAIN_VERSION=2; skipping v1 genesis seed and starting from an empty chain");
    return;
  }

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
  const allocationsPath = requireArg(args, "allocations", "tests/fixtures/genesis-allocations.json");
  const adminToken = requireArg(args, "admin-token", process.env.ADMIN_TOKEN);

  const artifacts = await buildGenesisArtifacts({
    chainId,
    sequencerPublicKeyHex,
    sequencerPrivateKeyHex,
    allocationsPath,
  });

  const response = await fetch(`${sequencerApiBaseUrl}/admin/bootstrap`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-admin-token": adminToken,
    },
    body: JSON.stringify({ block: artifacts.bootstrapPayload.block }),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(body.error?.message ?? `bootstrap failed with ${response.status}`);
  }
  console.log(`bootstrapped v1 genesis supply=${artifacts.genesisSupply.toString()}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
