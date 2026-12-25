import { CONFIG } from "./config.js";
import { registry } from "./registry.js";
import { quote } from "./service.js";

const [cmd, ...args] = process.argv.slice(2);

function flag(name: string, def?: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
}

async function main() {
  if (cmd === "pools") {
    await registry.refresh();
    console.table(registry.status);
    for (const p of registry.pools) console.log(`${p.active ? "✓" : "✗"} ${p.dex.padEnd(8)} ${p.id} ${p.label}  [${p.tokens.join(", ")}]`);
    return;
  }

  if (cmd === "quote" || cmd === "swap") {
    const valued = new Set(["--slippage", "--hops"]);
    const [tokenIn, tokenOut, amount] = args.filter((a, i) => !a.startsWith("--") && !valued.has(args[i - 1]));
    if (!tokenIn || !tokenOut || !amount) {
      console.log("usage: npm run quote -- <tokenIn> <tokenOut> <amount> [--slippage 50] [--hops 3]");
      console.log("example: npm run quote -- MOVE 0x<usdc-fa-address> 10");
      process.exit(1);
    }
    let sender: string | undefined;
    let account: any;
    let aptos: any;
    if (cmd === "swap") {
      if (!CONFIG.privateKey) throw new Error("set PRIVATE_KEY in .env to swap from the CLI");
      // the SDK is only loaded for execution, so quoting needs no dependencies
      const sdk: any = await import("@aptos-labs/ts-sdk" as string);
      aptos = new sdk.Aptos(new sdk.AptosConfig({ network: sdk.Network.CUSTOM, fullnode: CONFIG.rpc }));
      account = sdk.Account.fromPrivateKey({ privateKey: new sdk.Ed25519PrivateKey(CONFIG.privateKey) });
      sender = account.accountAddress.toString();
    }
    // use the disk snapshot if available (final quotes are still on-chain); --fresh re-reads all pools
    if (args.includes("--fresh") || !registry.restoreFromDisk()) await registry.refresh();
    const r = await quote({
      tokenIn,
      tokenOut,
      amount,
      slippageBps: Number(flag("slippage", "50")),
      maxHops: Number(flag("hops", "3")),
      sender,
    });
    console.log(JSON.stringify({ ...r, payload: undefined }, null, 2));
    if (cmd === "quote") return;

    if (!r.payload) throw new Error(r.payloadError || "no executable route");
    console.log("payload:", JSON.stringify(r.payload, null, 2));
    const tx = await aptos.transaction.build.simple({ sender, data: r.payload });
    const [sim] = await aptos.transaction.simulate.simple({ signerPublicKey: account.publicKey, transaction: tx });
    console.log(`simulation: ${sim.success ? "OK" : "FAILED"} (${sim.vm_status}), gas ${sim.gas_used}`);
    if (!sim.success) process.exit(1);
    if (!args.includes("--yes")) {
      console.log("Simulation succeeded. Run again with --yes to actually send the transaction.");
      return;
    }
    const pending = await aptos.signAndSubmitTransaction({ signer: account, transaction: tx });
    const done = await aptos.waitForTransaction({ transactionHash: pending.hash });
    console.log(`tx ${done.success ? "succeeded" : "failed"}: https://explorer.movementnetwork.xyz/txn/${pending.hash}?network=mainnet`);
    return;
  }

  console.log("commands: pools | quote | swap");
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error("error:", e.message || e);
    process.exit(1);
  },
);
