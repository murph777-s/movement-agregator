import { buildPayload, applySlippage } from "./builder.js";
import { CONFIG } from "./config.js";
import { registry } from "./registry.js";
import { bestRoutes, describeRoute } from "./router.js";
import { formatUnits, getTokenInfo, parseUnits, resolveToken, type TokenInfo } from "./tokens.js";
import type { Route } from "./types.js";
import { normAddr, runHighPriority } from "./rpc.js";

export interface QuoteRequest {
  tokenIn: string;
  tokenOut: string;
  /** amount in human units (e.g. "1.5") */
  amount?: string;
  /** or the raw amount (smallest unit) */
  amountRaw?: string;
  slippageBps?: number;
  sender?: string;
  maxHops?: number;
}

async function tokenMap(route: Route | null, extra: string[]): Promise<Map<string, TokenInfo>> {
  const set = new Set(extra);
  route?.paths.forEach((p) => p.hops.forEach((h) => (set.add(h.tokenIn), set.add(h.tokenOut))));
  const m = new Map<string, TokenInfo>();
  await Promise.all(
    [...set].map(async (a) => {
      try {
        m.set(a, await getTokenInfo(a));
      } catch {
        m.set(a, { address: a, symbol: a.slice(0, 6) + "…" + a.slice(-4), name: "", decimals: 8 });
      }
    }),
  );
  return m;
}

function routeJson(r: Route | null, tokens: Map<string, TokenInfo>, slippageBps: number) {
  if (!r) return null;
  const tOut = tokens.get(r.tokenOut)!;
  const minOut = applySlippage(r.amountOut, slippageBps);
  return {
    amountOut: r.amountOut.toString(),
    amountOutFormatted: formatUnits(r.amountOut, tOut.decimals),
    minOut: minOut.toString(),
    minOutFormatted: formatUnits(minOut, tOut.decimals),
    directExecutable: r.directExecutable,
    paths: describeRoute(r, (a) => tokens.get(a)?.symbol ?? a),
  };
}

export function quote(req: QuoteRequest) {
  // RPC requests for quotes jump ahead of background pool refreshes
  return runHighPriority(() => quoteInner(req));
}

async function quoteInner(req: QuoteRequest) {
  if (!registry.lastUpdate) throw new Error("pool data is still loading from chain (~5 minutes the first time), try again shortly");
  const tokenIn = await resolveToken(req.tokenIn);
  const tokenOut = await resolveToken(req.tokenOut);
  const slippageBps = req.slippageBps ?? 50;
  const tIn = await getTokenInfo(tokenIn);
  const amountIn = req.amountRaw ? BigInt(req.amountRaw) : parseUnits(req.amount ?? "0", tIn.decimals);

  const t0 = Date.now();
  const { best, executable } = await bestRoutes(tokenIn, tokenOut, amountIn, { maxHops: req.maxHops });
  const tokens = await tokenMap(best, [tokenIn, tokenOut]);
  if (executable && executable !== best) for (const [k, v] of await tokenMap(executable, [])) tokens.set(k, v);

  let payload = null;
  let payloadError: string | null = null;
  if (req.sender && executable) {
    try {
      payload = buildPayload(executable, normAddr(req.sender), slippageBps);
    } catch (e) {
      payloadError = (e as Error).message;
    }
  }
  return {
    tokenIn: tokens.get(tokenIn),
    tokenOut: tokens.get(tokenOut),
    amountIn: amountIn.toString(),
    amountInFormatted: formatUnits(amountIn, tIn.decimals),
    slippageBps,
    best: routeJson(best, tokens, slippageBps),
    executable: routeJson(executable, tokens, slippageBps),
    aggregatorDeployed: !!CONFIG.aggregatorAddress,
    payload,
    payloadError,
    ms: Date.now() - t0,
  };
}

type TokenRow = TokenInfo & { pools: number };
let tokenCache: { at: number; rows: TokenRow[] } | null = null;
let tokenInflight: Promise<TokenRow[]> | null = null;

/** List of tokens with active pools. Cached per registry refresh: token metadata takes 3 views
 *  per token, so without the cache the first page load could take minutes on the public RPC. */
export async function listTokens(): Promise<TokenRow[]> {
  if (!registry.lastUpdate) return [];
  if (tokenCache && tokenCache.at === registry.lastUpdate) return tokenCache.rows;
  if (tokenInflight) return tokenCache?.rows ?? tokenInflight;
  const at = registry.lastUpdate;
  tokenInflight = runHighPriority(async () => {
    const addrs = registry.tokens();
    const infos = await Promise.all(addrs.map((a) => getTokenInfo(a).catch(() => null)));
    const poolCount = new Map<string, number>();
    for (const p of registry.pools) if (p.active) for (const t of p.tokens) poolCount.set(t, (poolCount.get(t) ?? 0) + 1);
    const rows = infos
      .filter((x): x is TokenInfo => !!x)
      .map((t) => ({ ...t, pools: poolCount.get(t.address) ?? 0 }))
      .sort((a, b) => b.pools - a.pools);
    tokenCache = { at, rows };
    return rows;
  }).finally(() => (tokenInflight = null));
  return tokenCache?.rows ?? tokenInflight;
}

export function status() {
  return {
    rpc: CONFIG.rpc,
    aggregator: CONFIG.aggregatorAddress || null,
    lastUpdate: registry.lastUpdate ? new Date(registry.lastUpdate).toISOString() : null,
    refreshing: registry.refreshing,
    fromSnapshot: registry.snapshotAt ? new Date(registry.snapshotAt).toISOString() : null,
    tokensReady: !!tokenCache,
    pools: registry.byDex(),
    activePools: registry.pools.filter((p) => p.active).length,
    dex: registry.status,
  };
}
