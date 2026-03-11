import "dotenv/config";

import { createWallet, writeWallet } from "./wallet-lib.js";
import { optionalArg, parseCliArgs } from "./cli.js";

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const wallet = createWallet(optionalArg(args, "private-key-hex"));
  const out = optionalArg(args, "out");

  if (out) {
    await writeWallet(out, wallet);
    console.log(`wrote wallet ${out}`);
  }
  console.log(JSON.stringify(wallet, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
