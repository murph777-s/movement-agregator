import { CONFIG, ROUTER_DEFAULTS } from "./config.js";
import { registry } from "./registry.js";
import { view } from "./rpc.js";
import { STANDALONE_DEXES, type DexName, type Hop, type PathQuote, type Pool, type Route } from "./types.js";

export interface RouteOptions {
  maxHops?: number;
  maxSplits?: number;
  /** only routes executable directly via a DEX entry function (without the aggregator contract) */
  directOnly?: boolean;
  excludeDexes?: DexName[];
}

interface Partial {
  hops: Hop[];
  token: string;
  est: bigint;
  pools: Set<string>;
  visited: Set<string>;
}

const BEAM_PER_TOKEN = 6;
const isStandalone = (hops: Hop[]) => hops.some((h) => STANDALONE_DEXES.includes(h.pool.dex));
const MAX_FRONTIER = 400;

/** Routes that can be sent straight to a DEX entry function without our contract */
export function isDirectPath(hops: Hop[]): boolean {
  if (!hops.length) return false;
  const dex = hops[0].pool.dex;
  if (!hops.every((h) => h.pool.dex === dex)) return false;
  if (dex === "yuzu") return true; // yuzu has scripts::*_multi_hops
  if (dex === "liquidswap") return hops.length <= 4; // MultiRouter fa_swap_exact_coin_for_coin_x1..x4
  return hops.length === 1; // meridian & mosaic: single-hop entries only
}

function candidatePaths(tokenIn: string, tokenOut: string, amountIn: bigint, o: Required<RouteOptions>): Partial[] {
  const done: Partial[] = [];
  let frontier: Partial[] = [{ hops: [], token: tokenIn, est: amountIn, pools: new Set(), visited: new Set([tokenIn]) }];
  for (let depth = 1; depth <= o.maxHops && frontier.length; depth++) {
    const next: Partial[] = [];
    for (const st of frontier) {
      for (const e of registry.graph.get(st.token) ?? []) {
        const p = e.pool;
        if (st.pools.has(p.id) || o.excludeDexes.includes(p.dex)) continue;
        if (e.tokenOut !== tokenOut && (st.visited.has(e.tokenOut) || depth === o.maxHops)) continue;
        if (o.directOnly && st.hops.length && st.hops[0].pool.dex !== p.dex) continue;
        // standalone DEXes (liquidswap) can't be called by the aggregator contract: don't mix with other DEXes
        if (st.hops.length && st.hops[0].pool.dex !== p.dex && (STANDALONE_DEXES.includes(p.dex) || STANDALONE_DEXES.includes(st.hops[0].pool.dex))) continue;
        let est: bigint;
        try {
          est = p.estimateOut(st.token, e.tokenOut, st.est);
        } catch {
          continue;
        }
        if (est <= 0n) continue;
        const hops = [...st.hops, { pool: p, tokenIn: st.token, tokenOut: e.tokenOut }];
        const np: Partial = { hops, token: e.tokenOut, est, pools: new Set(st.pools).add(p.id), visited: new Set(st.visited).add(e.tokenOut) };
        if (e.tokenOut === tokenOut) {
          if (!o.directOnly || isDirectPath(hops)) done.push(np);
        } else next.push(np);
      }
    }
    // beam: keep the best N per token
    const byToken = new Map<string, Partial[]>();
    for (const s of next) (byToken.get(s.token) ?? byToken.set(s.token, []).get(s.token)!).push(s);
    frontier = [];
    for (const arr of byToken.values()) {
      arr.sort((a, b) => (b.est > a.est ? 1 : b.est < a.est ? -1 : 0));
      frontier.push(...arr.slice(0, BEAM_PER_TOKEN));
    }
    if (frontier.length > MAX_FRONTIER) frontier = frontier.slice(0, MAX_FRONTIER);
  }
  done.sort((a, b) => (b.est > a.est ? 1 : b.est < a.est ? -1 : 0));
  return done;
}

/** Accurate quote for a path (hop by hop, output of hop n becomes input of hop n+1) */
export async function quotePath(hops: Hop[], amountIn: bigint): Promise<bigint> {
  // if the aggregator contract is deployed: one view call for the whole path
  if (CONFIG.aggregatorAddress && hops.length > 1 && !isStandalone(hops)) {
    try {
      const [out] = await view<[string]>(`${CONFIG.aggregatorAddress}::router::quote_path`, [
        "0x1",
        // vector<u8> is written as a hex string in the JSON REST API
        "0x" + hops.map((h) => h.pool.dexId.toString(16).padStart(2, "0")).join(""),
        hops.map((h) => h.pool.id),
        hops.map((h) => h.tokenIn),
        hops.map((h) => h.tokenOut),
        amountIn.toString(),
      ]);
      return BigInt(out);
    } catch {
      /* fall back to per-hop quotes */
    }
  }
  let amt = amountIn;
  for (const h of hops) {
    if (amt <= 0n) return 0n;
    amt = await hopQuote(h, amt);
  }
  return amt;
}

// Per-hop quote memo. The "directOnly" pass and split sampling often repeat the same hop
// with the same amount; without the memo each one is a new RPC request. Reset whenever pool data changes.
const memo = new Map<string, Promise<bigint>>();
let memoAt = 0;
function hopQuote(h: Hop, amt: bigint): Promise<bigint> {
  if (memoAt !== registry.lastUpdate || memo.size > 20000) {
    memo.clear();
    memoAt = registry.lastUpdate;
  }
  const k = `${h.pool.id}|${h.tokenIn}|${h.tokenOut}|${amt}`;
  let p = memo.get(k);
  if (!p) {
    p = h.pool.quoteOut(h.tokenIn, h.tokenOut, amt);
    memo.set(k, p);
    p.catch(() => memo.delete(k));
  }
  return p;
}

const cmp = (a: bigint, b: bigint) => (b > a ? 1 : b < a ? -1 : 0);

export async function findRoute(tokenIn: string, tokenOut: string, amountIn: bigint, opts: RouteOptions = {}): Promise<Route | null> {
  if (tokenIn === tokenOut) throw new Error("input and output tokens are the same");
  if (amountIn <= 0n) throw new Error("amount must be > 0");
  await registry.ensureFresh();
  const o: Required<RouteOptions> = {
    maxHops: opts.maxHops ?? ROUTER_DEFAULTS.maxHops,
    maxSplits: opts.directOnly ? 1 : opts.maxSplits ?? ROUTER_DEFAULTS.maxSplits,
    directOnly: opts.directOnly ?? false,
    excludeDexes: opts.excludeDexes ?? [],
  };

  const cands = candidatePaths(tokenIn, tokenOut, amountIn, o).slice(0, ROUTER_DEFAULTS.maxCandidatePaths);
  if (!cands.length) return null;

  // 1) accurate quotes for all candidates
  const quoted = (
    await Promise.allSettled(cands.map(async (c) => ({ hops: c.hops, amountIn, amountOut: await quotePath(c.hops, amountIn) })))
  )
    .filter((r): r is PromiseFulfilledResult<PathQuote> => r.status === "fulfilled" && r.value.amountOut > 0n)
    .map((r) => r.value)
    .sort((a, b) => cmp(a.amountOut, b.amountOut));
  if (!quoted.length) return null;

  const best = quoted[0];
  let route: Route = {
    tokenIn,
    tokenOut,
    amountIn,
    amountOut: best.amountOut,
    paths: [best],
    directExecutable: isDirectPath(best.hops),
  };

  // 2) split the order across paths that don't share pools
  if (o.maxSplits > 1) {
    const disjoint: PathQuote[] = [];
    const used = new Set<string>();
    for (const q of quoted) {
      // splits are executed via the aggregator contract, so standalone DEX paths are excluded
      if (isStandalone(q.hops) || q.hops.some((h) => used.has(h.pool.id))) continue;
      disjoint.push(q);
      q.hops.forEach((h) => used.add(h.pool.id));
      if (disjoint.length >= o.maxSplits) break;
    }
    if (disjoint.length > 1) {
      const split = await optimizeSplit(disjoint, amountIn);
      // must be at least 0.1% better to cover the extra gas
      if (split && split.amountOut * 1000n > best.amountOut * 1001n) {
        route = { ...route, amountOut: split.amountOut, paths: split.paths, directExecutable: false };
      }
    }
  }
  return route;
}

/** Split amountIn across paths using output curves (on-chain sampling + linear interpolation) */
async function optimizeSplit(paths: PathQuote[], amountIn: bigint): Promise<{ amountOut: bigint; paths: PathQuote[] } | null> {
  const fracs = [0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9];
  const curves = await Promise.all(
    paths.map(async (p) => {
      const pts: [number, number][] = [[0, 0]];
      // Curve shape comes from the local estimate (no RPC), calibrated to the on-chain quote at 100%.
      // The final split is still re-quoted on-chain below.
      const estAt = (amt: bigint) => {
        let a = amt;
        for (const h of p.hops) a = a > 0n ? h.pool.estimateOut(h.tokenIn, h.tokenOut, a) : 0n;
        return Number(a);
      };
      const estFull = estAt(amountIn);
      const k = estFull > 0 ? Number(p.amountOut) / estFull : 0;
      fracs.forEach((f) => pts.push([f, estAt((amountIn * BigInt(Math.round(f * 1000))) / 1000n) * k]));
      pts.push([1, Number(p.amountOut)]);
      return pts;
    }),
  );
  const at = (pts: [number, number][], x: number) => {
    for (let i = 1; i < pts.length; i++)
      if (x <= pts[i][0]) {
        const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
        return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
      }
    return pts[pts.length - 1][1];
  };
  const steps = ROUTER_DEFAULTS.splitSteps;
  const alloc = paths.map(() => 0);
  for (let s = 0; s < steps; s++) {
    let bi = 0, bg = -Infinity;
    for (let i = 0; i < paths.length; i++) {
      const g = at(curves[i], (alloc[i] + 1) / steps) - at(curves[i], alloc[i] / steps);
      if (g > bg) { bg = g; bi = i; }
    }
    alloc[bi]++;
  }
  const chosen = paths.map((p, i) => ({ p, a: alloc[i] })).filter((x) => x.a > 0);
  if (chosen.length < 2) return null;

  // convert to bigint amounts, the rounding remainder goes to the last path
  let remaining = amountIn;
  const amounts = chosen.map((c, i) => {
    if (i === chosen.length - 1) return remaining;
    const v = (amountIn * BigInt(c.a)) / BigInt(steps);
    remaining -= v;
    return v;
  });
  const finals = await Promise.all(chosen.map((c, i) => quotePath(c.p.hops, amounts[i]).catch(() => 0n)));
  if (finals.some((f) => f <= 0n)) return null;
  return {
    amountOut: finals.reduce((a, b) => a + b, 0n),
    paths: chosen.map((c, i) => ({ hops: c.p.hops, amountIn: amounts[i], amountOut: finals[i] })),
  };
}

/** Best route overall + best route executable right now */
export async function bestRoutes(tokenIn: string, tokenOut: string, amountIn: bigint, opts: RouteOptions = {}) {
  const best = await findRoute(tokenIn, tokenOut, amountIn, opts);
  let executable: Route | null = best;
  if (!CONFIG.aggregatorAddress && best && !best.directExecutable) {
    executable = await findRoute(tokenIn, tokenOut, amountIn, { ...opts, directOnly: true });
  }
  return { best, executable };
}

export function describeRoute(r: Route, sym: (a: string) => string) {
  return r.paths.map((p) => ({
    share: Number((p.amountIn * 10000n) / r.amountIn) / 100,
    amountIn: p.amountIn.toString(),
    amountOut: p.amountOut.toString(),
    hops: p.hops.map((h) => ({ dex: h.pool.dex, pool: h.pool.id, label: h.pool.label, from: sym(h.tokenIn), to: sym(h.tokenOut) })),
  }));
}

export type { Pool };
