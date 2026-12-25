import { DEX, DEX_ID } from "../config.js";
import { curveStableOut, weightedOut } from "../math/curves.js";
import { getAccountResources, objAddr, settle, view } from "../rpc.js";
import type { DexAdapter, Pool } from "../types.js";

const P = `${DEX.meridian}::pool`;

type Kind = "weighted" | "stable" | "metastable";

interface StaticInfo {
  locked: boolean;
  /** pool has been paused before (PoolPauseFlag resource exists) → pause status is checked via a view on each refresh */
  hasPauseFlag: boolean;
  kind: Kind;
  tokens: string[];
  weights: number[];
  amp: number;
  feeBps: number;
  precisionMultipliers: number[];
}

const staticCache = new Map<string, StaticInfo>();
const findRes = (rs: { type: string; data: any }[], name: string) => rs.find((r) => r.type === `${DEX.meridian}::pool::${name}`)?.data;

/**
 * Static pool info. Read from the Pool/StablePool/WeightedPool/MetaStablePool resources at the pool
 * address (1 GET) rather than 4-5 separate views: with ~250 pools, per-field views hit the RPC rate limit right away.
 */
async function loadStatic(pool: string): Promise<StaticInfo> {
  const hit = staticCache.get(pool);
  if (hit) return hit;
  const rs = await getAccountResources(pool);
  const core = findRes(rs, "Pool");
  if (!core) throw new Error(`Pool resource not found at ${pool}`);
  const meta = findRes(rs, "MetaStablePool");
  const stable = findRes(rs, "StablePool");
  const kind: Kind = meta ? "metastable" : stable ? "stable" : "weighted";
  let weights: number[] = [];
  let amp = 0;
  if (kind === "weighted") weights = (await view<[string[]]>(`${P}::pool_weights`, [pool]))[0].map(Number);
  else amp = Number(meta?.amp_factor ?? stable?.amp_factor ?? (await view<[string]>(`${P}::pool_amp_factor`, [pool]))[0]);
  const info: StaticInfo = { locked: !!core.locked, hasPauseFlag: !!findRes(rs, "PoolPauseFlag"), kind, tokens: core.assets_metadata.map(objAddr), weights, amp, feeBps: Number(core.swap_fee_bps), precisionMultipliers: (stable?.precision_multipliers ?? []).map(Number) };
  staticCache.set(pool, info);
  return info;
}

class MeridianPool implements Pool {
  dex = "meridian" as const;
  dexId: number;
  label: string;
  tokens: string[];
  constructor(
    public id: string,
    public s: StaticInfo,
    public balances: bigint[],
    public normalized: number[],
    public active: boolean,
  ) {
    this.tokens = s.tokens;
    this.dexId = s.kind === "weighted" ? DEX_ID.MERIDIAN_WEIGHTED : s.kind === "stable" ? DEX_ID.MERIDIAN_STABLE : DEX_ID.MERIDIAN_METASTABLE;
    this.label = `meridian-${s.kind} ${(s.feeBps / 100).toFixed(2)}%`;
  }
  reserveOf(token: string): bigint {
    const i = this.tokens.indexOf(token);
    return i < 0 ? 0n : this.balances[i];
  }
  estimateOut(tokenIn: string, tokenOut: string, amountIn: bigint): bigint {
    const i = this.tokens.indexOf(tokenIn), j = this.tokens.indexOf(tokenOut);
    if (i < 0 || j < 0) return 0n;
    if (this.s.kind === "weighted") {
      return weightedOut(this.balances[i], this.balances[j], this.s.weights[i], this.s.weights[j], amountIn, this.s.feeBps);
    }
    // stable / metastable: compute in normalized units, then convert back to token units
    const ri = this.normalized[i] / Number(this.balances[i] || 1n);
    const rj = this.normalized[j] / Number(this.balances[j] || 1n);
    if (!isFinite(ri) || !isFinite(rj) || ri <= 0 || rj <= 0) return 0n;
    const dyNorm = curveStableOut(this.normalized, i, j, Number(amountIn) * ri, this.s.amp, this.s.feeBps);
    const out = dyNorm / rj;
    return out > 0 ? BigInt(Math.floor(out)) : 0n;
  }
  async quoteOut(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<bigint> {
    const [preview] = await view<[{ amount_out: string }]>(`${P}::preview_swap_exact_in_${this.s.kind}`, [
      this.id,
      tokenIn,
      tokenOut,
      amountIn.toString(),
      { vec: [] }, // Option<address> = none
    ]);
    return BigInt(preview.amount_out);
  }
}

export const meridian: DexAdapter = {
  name: "meridian",
  async refresh() {
    const [[pools], [globalPaused]] = await Promise.all([view<[unknown[]]>(`${P}::pools`), view<[boolean]>(`${P}::swap_paused`)]);
    const ids = pools.map(objAddr);
    const out = await settle(
      ids.map(async (id) => {
        // resources are fetched only once (cached). Later refreshes just need pool_balances: 1 request per pool.
        const s = await loadStatic(id);
        const reqs: Promise<any>[] = [view<[string[]]>(`${P}::pool_balances`, [id])];
        // the PoolPauseFlag resource only exists if the pool has been paused before; only check the view if it does
        reqs.push(s.hasPauseFlag ? view<[boolean]>(`${P}::pool_swap_paused`, [id]) : Promise.resolve([false]));
        if (s.kind === "metastable") reqs.push(view<[string[]]>(`${P}::pool_balances_normalized`, [id]));
        const [[bal], [paused], norm] = await Promise.all(reqs);
        const balances = (bal as string[]).map(BigInt);
        let normalized: number[] = [];
        if (s.kind === "metastable") normalized = (norm[0] as string[]).map(Number);
        else if (s.kind === "stable") {
          const mult = s.precisionMultipliers.length ? s.precisionMultipliers : balances.map(() => 1);
          normalized = balances.map((b, i) => Number(b) * Number(mult[i]));
        }
        const active = !globalPaused && !paused && !s.locked && balances.every((b) => b > 0n);
        return new MeridianPool(id, s, balances, normalized, active);
      }),
      "meridian",
    );
    return out;
  },
  snapshot: (pools) =>
    (pools as MeridianPool[]).map((p) => ({ id: p.id, s: p.s, balances: p.balances.map(String), normalized: p.normalized, active: p.active })),
  restore: (data) =>
    (data as { id: string; s: StaticInfo; balances: string[]; normalized: number[]; active: boolean }[]).map((d) => {
      staticCache.set(d.id, d.s); // static info doesn't need to be re-fetched from chain
      return new MeridianPool(d.id, d.s, d.balances.map(BigInt), d.normalized, d.active);
    }),
};
