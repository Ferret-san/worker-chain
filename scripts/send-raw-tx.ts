import "dotenv/config";

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { defaultHttpBaseUrl, optionalArg, parseCliArgs } from "./cli.js";
import { fetchJson } from "./wallet-lib.js";

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const sequencerApiBaseUrl =
    optionalArg(args, "sequencer-api") ?? defaultHttpBaseUrl(process.env.SEQUENCER_PORT, 3000);
  const version = optionalArg(args, "version", process.env.CHAIN_VERSION ?? "1") === "2" ? 2 : 1;
  const admin = args.flags.has("admin");
  let rawTxHex = optionalArg(args, "raw-tx-hex");

  if (!rawTxHex) {
    const txFile = optionalArg(args, "tx-file");
    if (!txFile) {
      throw new Error("provide --raw-tx-hex or --tx-file");
    }
    const txJson = JSON.parse(await readFile(resolve(txFile), "utf8")) as { rawTxHex?: string };
    rawTxHex = txJson.rawTxHex;
  }

  if (!rawTxHex) {
    throw new Error("rawTxHex was not found");
  }

  const response = await fetchJson(
    `${sequencerApiBaseUrl}/${version === 2 ? (admin ? "v2/admin" : "v2") : "v1"}/tx`,
    {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(admin && process.env.ADMIN_TOKEN ? { "x-admin-token": process.env.ADMIN_TOKEN } : {}),
    },
    body: JSON.stringify({ rawTxHex }),
    },
  );
  console.log(JSON.stringify(response, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
