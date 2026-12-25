import { DEX, DEX_ID, LIQUIDSWAP_FEE_SCALE, LIQUIDSWAP_V05, MOVE_COIN_TYPE, MOVE_FA } from "../config.js";
import { cpmmOut, solidlyStableOut } from "../math/curves.js";
import { getAccountResources, normAddr, view } from "../rpc.js";
import { pairedFa } from "../tokens.js";
import type { DexAdapter, Pool } from "../types.js";

/**
 * Liquidswap v0.5 (Pontem) on Movement.
 *
 * Coin-based pools (generic <X, Y, Curve>), stored as
 * `liquidity_pool::LiquidityPool<X, Y, Curve>` resources in the LIQUIDSWAP_V05.poolAccount resource account.
 * FA tokens (USDC.e, WETH.e, …) enter pools via wrapper coins `<wrapper>::wrapped::*`;
 * the wrapper coin → FA mapping is read from the `wrapper::WrapperCoinInfo<T>` resources.
 *
 * Exact quote: `MultiRouter::views::get_amount_out<In, Out, Curve>(amount, 5)`.
 * Execution: `MultiRouter::router::fa_swap_exact_coin_for_coin_x{1..4}` (wraps/unwraps FA automatically).
 *
 * Liquidswap v1 (Liquidity Book, bin pools) is deliberately excluded: its liquidity is near zero and
 * its quote views abort / return 0 for the existing pools.
 */

const POOL_PREFIX = `${LIQUIDSWAP_V05.package}::liquidity_pool::LiquidityPool<`;
const WRAPPER_PREFIX = `${LIQUIDSWAP_V05.wrapper}::wrapper::WrapperCoinInfo<`;

interface PoolRaw {
  /** coin types X, Y (pool order), and curve */
  x: string;
  y: string;
  curve: string;
  reserveX: string;
  reserveY: string;
  fee: string;
  xScale: string;
  yScale: string;
  locked: boolean;
}

/** Split top-level generic type arguments: "A, B<C, D>, E" → ["A", "B<C, D>", "E"] */
function splitTypeArgs(s: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "<") depth++;
    if (ch === ">") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Normalize the address prefix of a coin type so it can be compared (0x1::… vs 0x000…1::…) */
function normType(t: string): string {
  const i = t.indexOf("::");
  return i > 0 ? normAddr(t.slice(0, i)) + t.slice(i) : t;
}

export class LiquidswapPool implements Pool {
  dex = "liquidswap" as const;
  dexId = DEX_ID.LIQUIDSWAP;
  id: string;
  label: string;
  active: boolean;
  stable: boolean;
  constructor(public r: PoolRaw, public tokens: string[]) {
    this.stable = r.curve.endsWith("::curves::Stable");
    // pools have no address of their own: id = the full type (unique and used in the payload)
    this.id = `${r.x}, ${r.y}, ${r.curve}`;
    this.label = `liquidswap-${this.stable ? "stable" : "volatile"} ${((Number(r.fee) / Number(LIQUIDSWAP_FEE_SCALE)) * 100).toFixed(2)}%`;
    this.active = !r.locked && BigInt(r.reserveX) > 0n && BigInt(r.reserveY) > 0n;
  }
  /** coin type for the side of the pool holding this FA token */
  coinOf(token: string): string {
    return token === this.tokens[0] ? this.r.x : this.r.y;
  }
  reserveOf(token: string): bigint {
    return token === this.tokens[0] ? BigInt(this.r.reserveX) : BigInt(this.r.reserveY);
  }
  estimateOut(tokenIn: string, _tokenOut: string, amountIn: bigint): bigint {
    const xIn = tokenIn === this.tokens[0];
    const rIn = BigInt(xIn ? this.r.reserveX : this.r.reserveY);
    const rOut = BigInt(xIn ? this.r.reserveY : this.r.reserveX);
    const fee = BigInt(this.r.fee);
    if (!this.stable) return cpmmOut(rIn, rOut, amountIn, fee, LIQUIDSWAP_FEE_SCALE);
    const sIn = BigInt(xIn ? this.r.xScale : this.r.yScale);
    const sOut = BigInt(xIn ? this.r.yScale : this.r.xScale);
    return solidlyStableOut(rIn, rOut, amountIn, sIn, sOut, fee, LIQUIDSWAP_FEE_SCALE);
  }
  async quoteOut(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<bigint> {
    const [out] = await view<[string]>(
      `${DEX.liquidswapRouter}::views::get_amount_out`,
      [amountIn.toString(), LIQUIDSWAP_V05.version],
      [this.coinOf(tokenIn), this.coinOf(tokenOut), this.r.curve],
    );
    return BigInt(out);
  }
}

/** coin type → FA address. AptosCoin = MOVE, Liquidswap wrapper coin → its original FA, the rest → paired FA. */
async function wrapperMap(): Promise<Map<string, string>> {
  const m = new Map<string, string>([[normType(MOVE_COIN_TYPE), MOVE_FA]]);
  const rs = await getAccountResources(LIQUIDSWAP_V05.wrapper, 1000);
  for (const r of rs) {
    if (!r.type.startsWith(WRAPPER_PREFIX)) continue;
    const coin = normType(r.type.slice(WRAPPER_PREFIX.length, -1));
    const fa = r.data?.metadata?.inner;
    if (fa) m.set(coin, normAddr(fa));
  }
  return m;
}

async function toFa(coin: string, wrapped: Map<string, string>): Promise<string | null> {
  return wrapped.get(normType(coin)) ?? (await pairedFa(coin));
}

export const liquidswap: DexAdapter = {
  name: "liquidswap",
  async refresh() {
    const [rs, wrapped] = await Promise.all([getAccountResources(LIQUIDSWAP_V05.poolAccount, 1000), wrapperMap()]);
    const pools: LiquidswapPool[] = [];
    for (const r of rs) {
      if (!r.type.startsWith(POOL_PREFIX)) continue;
      const [x, y, curve] = splitTypeArgs(r.type.slice(POOL_PREFIX.length, -1));
      // deployer test tokens, not real assets
      if (!x || !y || !curve || /::test_coins::/.test(x + y)) continue;
      const [fx, fy] = await Promise.all([toFa(x, wrapped), toFa(y, wrapped)]);
      if (!fx || !fy || fx === fy) continue; // coins without a paired FA can't be routed
      const d = r.data;
      const raw: PoolRaw = {
        x,
        y,
        curve,
        reserveX: String(d.coin_x_reserve?.value ?? "0"),
        reserveY: String(d.coin_y_reserve?.value ?? "0"),
        fee: String(d.fee ?? "30"),
        xScale: String(d.x_scale ?? "0"),
        yScale: String(d.y_scale ?? "0"),
        locked: !!d.locked,
      };
      pools.push(new LiquidswapPool(raw, [fx, fy]));
    }
    return pools;
  },
  snapshot: (pools) => (pools as LiquidswapPool[]).map((p) => ({ r: p.r, tokens: p.tokens })),
  restore: (data) => (data as { r: PoolRaw; tokens: string[] }[]).map((d) => new LiquidswapPool(d.r, d.tokens)),
};
