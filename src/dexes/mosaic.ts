import { CONFIG, DEX, DEX_ID, MOSAIC_FEE_SCALE } from "../config.js";
import { cpmmOut, solidlyStableOut } from "../math/curves.js";
import { isAddr, normAddr, objAddr, settle, view } from "../rpc.js";
import { pairedFa } from "../tokens.js";
import type { DexAdapter, Pool } from "../types.js";

const LP = `${DEX.mosaicAmm}::liquidity_pool`;

interface MosaicPoolView {
  pool_addr: string;
  is_stable: boolean;
  token_x: string;
  token_y: string;
  token_x_reserve: string;
  token_y_reserve: string;
  x_scale: string;
  y_scale: string;
  is_locked: boolean;
  fee: string;
  protocol_fee: string;
}

/** token_x/token_y in the view are Strings: either an FA address or a coin type */
async function tokenFromString(s: string): Promise<string | null> {
  const t = s.trim();
  if (isAddr(t)) return normAddr(t);
  if (/^[0-9a-fA-F]{1,64}$/.test(t)) return normAddr("0x" + t);
  if (t.includes("::")) return pairedFa(t);
  return null;
}

class MosaicPool implements Pool {
  dex = "mosaic" as const;
  dexId = DEX_ID.MOSAIC;
  id: string;
  label: string;
  active: boolean;
  constructor(public v: MosaicPoolView, public tokens: string[]) {
    this.id = normAddr(v.pool_addr);
    this.label = `mosaic-${v.is_stable ? "stable" : "volatile"} ${((Number(v.fee) / Number(MOSAIC_FEE_SCALE)) * 100).toFixed(2)}%`;
    this.active = !v.is_locked && BigInt(v.token_x_reserve) > 0n && BigInt(v.token_y_reserve) > 0n;
  }
  reserveOf(token: string): bigint {
    return token === this.tokens[0] ? BigInt(this.v.token_x_reserve) : BigInt(this.v.token_y_reserve);
  }
  estimateOut(tokenIn: string, tokenOut: string, amountIn: bigint): bigint {
    const xIn = tokenIn === this.tokens[0];
    const rIn = xIn ? BigInt(this.v.token_x_reserve) : BigInt(this.v.token_y_reserve);
    const rOut = xIn ? BigInt(this.v.token_y_reserve) : BigInt(this.v.token_x_reserve);
    const fee = BigInt(this.v.fee);
    if (!this.v.is_stable) return cpmmOut(rIn, rOut, amountIn, fee, MOSAIC_FEE_SCALE);
    const sIn = BigInt(xIn ? this.v.x_scale : this.v.y_scale);
    const sOut = BigInt(xIn ? this.v.y_scale : this.v.x_scale);
    return solidlyStableOut(rIn, rOut, amountIn, sIn, sOut, fee, MOSAIC_FEE_SCALE);
  }
  async quoteOut(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<bigint> {
    // Mosaic's router::get_amount_out is not a #[view], so our aggregator contract wraps it
    if (CONFIG.aggregatorAddress) {
      try {
        const [out] = await view<[string]>(`${CONFIG.aggregatorAddress}::router::quote_mosaic`, [this.id, tokenIn, tokenOut, amountIn.toString()]);
        return BigInt(out);
      } catch (e) {
        console.warn("[mosaic] quote_mosaic failed, using local estimate:", (e as Error).message);
      }
    }
    return this.estimateOut(tokenIn, tokenOut, amountIn);
  }
}

export const mosaic: DexAdapter = {
  name: "mosaic",
  async refresh() {
    const [count] = await view<[string]>(`${LP}::count_pool`);
    const n = Number(count);
    if (!n) return [];
    // get_pools(a, b): a=0 and b=n returns all pools, whatever the second parameter means
    let [views] = await view<[MosaicPoolView[]]>(`${LP}::get_pools`, ["0", String(n)]);
    if (views.length < n) {
      // fallback: fetch one by one
      const [all] = await view<[unknown[]]>(`${LP}::all_pools`);
      views = (await settle(all.map((p) => view<[MosaicPoolView]>(`${LP}::get_pool_view`, [objAddr(p)]).then((r) => r[0])), "mosaic"));
    }
    const pools = await settle(
      views.map(async (v) => {
        const [x, y] = await Promise.all([tokenFromString(v.token_x), tokenFromString(v.token_y)]);
        if (!x || !y) throw new Error(`unrecognized token in pool ${v.pool_addr}`);
        return new MosaicPool(v, [x, y]);
      }),
      "mosaic",
    );
    return pools;
  },
  snapshot: (pools) => (pools as MosaicPool[]).map((p) => ({ v: p.v, tokens: p.tokens })),
  restore: (data) => (data as { v: MosaicPoolView; tokens: string[] }[]).map((d) => new MosaicPool(d.v, d.tokens)),
};
