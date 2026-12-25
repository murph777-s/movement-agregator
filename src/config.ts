import { readFileSync, existsSync } from "node:fs";

// Minimal .env loader (no dotenv dependency)
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const env = (k: string, d = "") => (process.env[k] ?? d).trim();

export const CONFIG = {
  rpc: env("MOVEMENT_RPC", "https://mainnet.movementnetwork.xyz/v1").replace(/\/$/, ""),
  aggregatorAddress: env("AGGREGATOR_ADDRESS"),
  port: Number(env("PORT", "8787")),
  host: env("HOST", "0.0.0.0"),
  poolRefreshMs: Number(env("POOL_REFRESH_MS", "15000")),
  rpcConcurrency: Number(env("RPC_CONCURRENCY", "4")),
  rpcRps: Number(env("RPC_RPS", "8")),
  rpcTimeoutMs: Number(env("RPC_TIMEOUT_MS", "15000")),
  privateKey: env("PRIVATE_KEY"),
};

/**
 * DEX package addresses on Movement mainnet.
 * All verified directly against the on-chain ABI (endpoint /v1/accounts/{addr}/module/{name}).
 */
export const DEX = {
  // Yuzu CLMM, package "Yuzuswap"
  yuzu: "0x46566b4a16a1261ab400ab5b9067de84ba152b5eb4016b217187f2a2ca980c5a",
  // Meridian AMM, package "MeridianAmm" (weighted / stable / metastable pools)
  meridian: "0xfbdb3da73efcfa742d542f152d65fc6da7b55dee864cd66475213e4be18c9d54",
  // Mosaic AMM, package "MosaicAMM" (volatile & stable, Liquidswap-style)
  mosaicAmm: "0x26a95d4bd7d7fc3debf6469ff94837e03e887088bef3a3f2d08d1131141830d3",
  // Liquidswap MultiRouter (Pontem), package "MultiRouter": entry fa_swap_* + views get_amount_out
  liquidswapRouter: "0x97529f5d2d9c0b1b6595b731e70166ea5314ab8682af04d58040898b5b07bc90",
} as const;

/** Liquidswap v0.5 on Movement (coin pools <X, Y, Curve>). Verified against on-chain resources & ABI. */
export const LIQUIDSWAP_V05 = {
  // package "Liquidswapv05": liquidity_pool, curves, router
  package: "0xd5367fdfa219cb0a108c7751cdbfbb02bfcb71ea932c33007b10a05ae5502500",
  // resource account where the LiquidityPool<X, Y, Curve> resources are stored
  poolAccount: "0x3851f155e7fc5ec98ce9dbcaf04b2cb0521c562463bd128f9d1331b38c497cf3",
  // FA→coin wrapper package (wrapped::USDCe, …) + WrapperCoinInfo<T> holding the FA metadata
  wrapper: "0x4763c5cfde8517f48e930f7ece14806d75b98ce31b0b4eab99f49a067f5b5ef2",
  // version code in MultiRouter: 5 = v0.5 (0x0a = v1 Liquidity Book, unused)
  version: 5,
  // placeholder BinStep type argument for v0/v0.5 hops
  binStepPlaceholder: "0x97529f5d2d9c0b1b6595b731e70166ea5314ab8682af04d58040898b5b07bc90::router::BinStepV0V05",
} as const;

/** Liquidswap fee denominator (fee 30 = 0.3%, stable 4 = 0.04%) */
export const LIQUIDSWAP_FEE_SCALE = 10000n;

/** Native MOVE: coin 0x1::aptos_coin::AptosCoin, its paired FA is at 0xa */
export const MOVE_COIN_TYPE = "0x1::aptos_coin::AptosCoin";
export const MOVE_FA = "0x000000000000000000000000000000000000000000000000000000000000000a";

/** Yuzu CLMM sqrt price limits (from docs.yuzu.finance, same as those used by on-chain swap txs) */
export const YUZU_MIN_SQRT_PRICE = 281480266797392n;
export const YUZU_MAX_SQRT_PRICE = 5192199275492655220258463701383891n;

/** DEX IDs used by the aggregator contract (must match move/aggregator/sources/router.move) */
export const DEX_ID = {
  YUZU: 1,
  MERIDIAN_WEIGHTED: 2,
  MERIDIAN_STABLE: 3,
  MERIDIAN_METASTABLE: 4,
  MOSAIC: 5,
  /** Liquidswap: generic coin pools, can't be called by the aggregator contract (needs static type
   *  arguments). Only executed via the Liquidswap MultiRouter, so never mixed with other DEXes. */
  LIQUIDSWAP: 0,
} as const;

/** Mosaic AMM fee denominator for local quotes (its bytecode has the constant 10000). The final
 *  quote is still checked on-chain (via the aggregator contract's view or tx simulation). */
export const MOSAIC_FEE_SCALE = 10000n;

export const ROUTER_DEFAULTS = {
  maxHops: 3,
  maxCandidatePaths: 12, // number of best paths (by local estimate) re-quoted on-chain
  maxSplits: 3, // max parallel paths for split orders
  splitSteps: 20, // split granularity (5% per step)
};
