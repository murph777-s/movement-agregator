export type DexName = "yuzu" | "meridian" | "mosaic" | "liquidswap";

/** DEXes the aggregator contract can't call: their routes must stay entirely within that DEX */
export const STANDALONE_DEXES: readonly DexName[] = ["liquidswap"];

export interface Pool {
  dex: DexName;
  /** pool object address */
  id: string;
  /** DEX ID for the aggregator contract (see DEX_ID) */
  dexId: number;
  /** FA metadata addresses of the tokens in the pool (normalized) */
  tokens: string[];
  /** short label, e.g. "yuzu clmm 0.3%" */
  label: string;
  /** false if the pool is locked / swaps are paused */
  active: boolean;
  /** fast output estimate (off-chain) for route search */
  estimateOut(tokenIn: string, tokenOut: string, amountIn: bigint): bigint;
  /** accurate quote (on-chain view when available) */
  quoteOut(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<bigint>;
  /** approximate tokenOut-side liquidity (for filtering dust pools) */
  reserveOf(token: string): bigint;
}

export interface DexAdapter {
  name: DexName;
  /** fetch the pool list + latest state */
  refresh(): Promise<Pool[]>;
  /** raw pool data to save to disk (JSON) */
  snapshot(pools: Pool[]): unknown;
  /** rebuild pools from the disk snapshot */
  restore(data: unknown): Pool[];
}

export interface Hop {
  pool: Pool;
  tokenIn: string;
  tokenOut: string;
}

export interface PathQuote {
  hops: Hop[];
  amountIn: bigint;
  amountOut: bigint;
}

export interface Route {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  amountOut: bigint;
  /** one or more parallel paths (split) */
  paths: PathQuote[];
  /** true if executable without the aggregator contract */
  directExecutable: boolean;
}

export interface EntryPayload {
  function: `${string}::${string}::${string}`;
  typeArguments: string[];
  functionArguments: (string | number | boolean | string[] | number[] | boolean[])[];
}
