import { DEX, DEX_ID, YUZU_MAX_SQRT_PRICE, YUZU_MIN_SQRT_PRICE } from "../config.js";
import { clmmOut } from "../math/curves.js";
import { normAddr, objAddr, settle, view } from "../rpc.js";
import type { DexAdapter, Pool } from "../types.js";

const LP = `${DEX.yuzu}::liquidity_pool`;

interface YuzuPoolView {
  pool_addr: string;
  token_0: string;
  token_1: string;
  token_0_decimals: number;
  token_1_decimals: number;
  token_0_reserve: string;
  token_1_reserve: string;
  current_tick: number;
  current_sqrt_price: string;
  liquidity: string;
  fee_rate: string;
  tick_spacing: number;
}

// Yuzu sqrt price: MIN ≈ 2^48 and MAX ≈ 2^112 → fixed-point format with 80 fractional bits
const SQRT_Q = 80;
// Uniswap V3-style fee_rate (per 1e6). For estimates only; final quotes use on-chain quote_swap.
const FEE_DEN = 1_000_000;

class YuzuPool implements Pool {
  dex = "yuzu" as const;
  dexId = DEX_ID.YUZU;
  active = true;
  id: string;
  tokens: string[];
  label: string;
  constructor(public v: YuzuPoolView) {
    this.id = normAddr(v.pool_addr);
    this.tokens = [normAddr(v.token_0), normAddr(v.token_1)];
    this.label = `yuzu-clmm ${(Number(v.fee_rate) / 10000).toFixed(2)}%`;
    this.active = BigInt(v.liquidity) > 0n;
  }
  reserveOf(token: string): bigint {
    return token === this.tokens[0] ? BigInt(this.v.token_0_reserve) : BigInt(this.v.token_1_reserve);
  }
  estimateOut(tokenIn: string, tokenOut: string, amountIn: bigint): bigint {
    const zfo = tokenIn === this.tokens[0];
    const est = clmmOut(BigInt(this.v.current_sqrt_price), BigInt(this.v.liquidity), SQRT_Q, zfo, amountIn, Number(this.v.fee_rate), FEE_DEN);
    const cap = this.reserveOf(tokenOut);
    return est > cap ? cap : est;
  }
  async quoteOut(tokenIn: string, _tokenOut: string, amountIn: bigint): Promise<bigint> {
    const zfo = tokenIn === this.tokens[0];
    const limit = zfo ? YUZU_MIN_SQRT_PRICE : YUZU_MAX_SQRT_PRICE;
    const [ain, aout] = await view<[string, string, string]>(`${LP}::quote_swap`, [
      "0x1",
      this.id,
      zfo,
      true,
      amountIn.toString(),
      limit.toString(),
    ]);
    // if the pool can't fill the entire input, treat it as invalid
    if (BigInt(ain) < amountIn) return 0n;
    return BigInt(aout);
  }
}

export const yuzu: DexAdapter = {
  name: "yuzu",
  async refresh() {
    const [all] = await view<[unknown[]]>(`${LP}::get_all_pools`);
    const addrs = all.map(objAddr);
    const chunks: string[][] = [];
    for (let i = 0; i < addrs.length; i += 40) chunks.push(addrs.slice(i, i + 40));
    const res = await settle(
      chunks.map((c) => view<[YuzuPoolView[]]>(`${LP}::get_pool_views_by_addresses`, [c])),
      "yuzu",
    );
    return res.flatMap(([views]) => views.map((v) => new YuzuPool(v)));
  },
  snapshot: (pools) => (pools as YuzuPool[]).map((p) => p.v),
  restore: (data) => (data as YuzuPoolView[]).map((v) => new YuzuPool(v)),
};
