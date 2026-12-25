import { CONFIG, DEX, LIQUIDSWAP_V05, MOVE_COIN_TYPE, MOVE_FA } from "./config.js";
import type { LiquidswapPool } from "./dexes/liquidswap.js";
import { isDirectPath } from "./router.js";
import type { EntryPayload, Route } from "./types.js";

export function applySlippage(amountOut: bigint, slippageBps: number): bigint {
  if (slippageBps < 0 || slippageBps > 5000) throw new Error("slippage must be 0..5000 bps");
  return (amountOut * BigInt(10000 - slippageBps)) / 10000n;
}

/**
 * Build the entry function payload for a route.
 * - Single-DEX route → that DEX's own entry function (our contract is not needed)
 * - Cross-DEX / split route → aggregator contract (AGGREGATOR_ADDRESS)
 */
export function buildPayload(route: Route, recipient: string, slippageBps: number): EntryPayload {
  const minOut = applySlippage(route.amountOut, slippageBps).toString();
  const amountIn = route.amountIn.toString();
  const isMoveIn = route.tokenIn === MOVE_FA;

  if (route.paths.length === 1 && isDirectPath(route.paths[0].hops)) {
    const hops = route.paths[0].hops;
    const dex = hops[0].pool.dex;
    if (dex === "yuzu") {
      const pools = hops.map((h) => h.pool.id);
      // MOVE goes in via the coin version so that unmigrated CoinStore balances are still picked up
      return isMoveIn
        ? {
            function: `${DEX.yuzu}::scripts::swap_exact_coin_for_fa_multi_hops`,
            typeArguments: [MOVE_COIN_TYPE],
            functionArguments: [pools, amountIn, minOut, recipient],
          }
        : {
            function: `${DEX.yuzu}::scripts::swap_exact_fa_for_fa_multi_hops`,
            typeArguments: [],
            functionArguments: [pools, route.tokenIn, amountIn, minOut, recipient],
          };
    }
    if (dex === "liquidswap") {
      // Liquidswap MultiRouter: type args = coins along the path, then Curve per hop, then BinStep per hop.
      // FA inputs/outputs (USDC.e, etc.) are wrapped/unwrapped automatically by fa_*; output goes to the sender.
      // Arguments: amount_in, vector<u64> min output per hop (last hop = route min_out, intermediate hops 0),
      // vector<u8> version per hop (5 = v0.5), vector<bool> per hop (no effect for v0.5).
      // This format was matched against Liquidswap UI transactions and verified via simulation.
      const ps = hops.map((h) => h.pool as LiquidswapPool);
      const coins = [ps[0].coinOf(hops[0].tokenIn), ...hops.map((h, i) => ps[i].coinOf(h.tokenOut))];
      return {
        function: `${DEX.liquidswapRouter}::router::fa_swap_exact_coin_for_coin_x${hops.length}`,
        typeArguments: [...coins, ...ps.map((p) => p.r.curve), ...ps.map(() => LIQUIDSWAP_V05.binStepPlaceholder)],
        functionArguments: [amountIn, hops.map((_, i) => (i === hops.length - 1 ? minOut : "0")), // versions must be a number array: the SDK reads the hex string "0x05" as UTF-8 bytes → ERR_WRONG_VERSION_ARRAY_LENGTH
        hops.map(() => LIQUIDSWAP_V05.version), hops.map(() => false)],
      };
    }
    const h = hops[0];
    if (dex === "meridian") {
      const kind = h.pool.label.split(" ")[0].replace("meridian-", "");
      // note: Meridian's entry has no recipient parameter, output goes to the sender
      return {
        function: `${DEX.meridian}::pool::swap_exact_in_${kind}_entry`,
        typeArguments: [],
        functionArguments: [h.pool.id, h.tokenIn, amountIn, h.tokenOut, minOut],
      };
    }
    if (dex === "mosaic") {
      return isMoveIn
        ? {
            function: `${DEX.mosaicAmm}::scripts::swap_exact_coin_for_asset`,
            typeArguments: [MOVE_COIN_TYPE],
            functionArguments: [h.pool.id, amountIn, h.tokenOut, minOut, recipient],
          }
        : {
            function: `${DEX.mosaicAmm}::scripts::swap_exact_asset_for_asset`,
            typeArguments: [],
            functionArguments: [h.pool.id, h.tokenIn, amountIn, h.tokenOut, minOut, recipient],
          };
    }
  }

  if (!CONFIG.aggregatorAddress) {
    throw new Error("this route is cross-DEX / split and needs the aggregator contract. Publish the move/aggregator folder, then set AGGREGATOR_ADDRESS.");
  }
  const splitAmounts: string[] = [];
  const hopCounts: string[] = [];
  const dexIds: number[] = [];
  const pools: string[] = [];
  const hopOuts: string[] = [];
  for (const p of route.paths) {
    splitAmounts.push(p.amountIn.toString());
    hopCounts.push(String(p.hops.length));
    for (const h of p.hops) {
      dexIds.push(h.pool.dexId);
      pools.push(h.pool.id);
      hopOuts.push(h.tokenOut);
    }
  }
  return {
    function: `${CONFIG.aggregatorAddress}::router::swap`,
    typeArguments: [],
    functionArguments: [route.tokenIn, route.tokenOut, amountIn, minOut, recipient, splitAmounts, hopCounts, dexIds, pools, hopOuts],
  };
}
