import { disk, saveDisk } from "./cache.js";
import { CONFIG } from "./config.js";
import { liquidswap } from "./dexes/liquidswap.js";
import { meridian } from "./dexes/meridian.js";
import { mosaic } from "./dexes/mosaic.js";
import { yuzu } from "./dexes/yuzu.js";
import type { DexAdapter, DexName, Pool } from "./types.js";

export const ADAPTERS: DexAdapter[] = [yuzu, meridian, mosaic, liquidswap];

export interface Edge {
  pool: Pool;
  tokenOut: string;
}

class Registry {
  pools: Pool[] = [];
  graph = new Map<string, Edge[]>();
  lastUpdate = 0;
  /** >0 while the data is still from the disk snapshot (not yet refreshed from chain) */
  snapshotAt = 0;
  status: Record<string, { pools: number; ok: boolean; error?: string; ms: number }> = {};
  private timer?: NodeJS.Timeout;
  private inflight?: Promise<void>;

  /** Load the pool snapshot from disk: the server can serve quotes from the very first second. */
  restoreFromDisk(): boolean {
    const snap = disk.pools;
    if (!snap) return false;
    const pools: Pool[] = [];
    for (const a of ADAPTERS) {
      try {
        if (snap.dex[a.name]) pools.push(...a.restore(snap.dex[a.name]));
      } catch (e) {
        console.warn(`[registry] snapshot ${a.name} is corrupt:`, (e as Error).message);
      }
    }
    if (!pools.length) return false;
    this.pools = pools;
    this.buildGraph();
    this.lastUpdate = Date.now();
    this.snapshotAt = snap.at;
    return true;
  }

  async refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    const run = async (a: DexAdapter) => {
      const t = Date.now();
      try {
        const p = await a.refresh();
        this.status[a.name] = { pools: p.length, ok: true, ms: Date.now() - t };
        // apply each DEX as soon as it finishes, without waiting for the others
        this.pools = [...this.pools.filter((x) => x.dex !== a.name), ...p];
        this.buildGraph();
        this.lastUpdate = Date.now();
        (disk.pools ??= { at: 0, dex: {} }).dex[a.name] = a.snapshot(p);
        disk.pools.at = Date.now();
        saveDisk();
      } catch (e) {
        // keep the old data for DEXes that failed
        this.status[a.name] = { pools: this.pools.filter((x) => x.dex === a.name).length, ok: false, error: (e as Error).message, ms: Date.now() - t };
      }
    };
    this.inflight = (async () => {
      // DEXes with few requests go first (yuzu ~3, mosaic ~2, liquidswap 2), then meridian (~1 request per pool).
      // If they all ran together, yuzu/mosaic requests would queue behind hundreds of meridian requests.
      const slow: DexName[] = ["meridian"];
      await Promise.all(ADAPTERS.filter((a) => !slow.includes(a.name)).map(run));
      await Promise.all(ADAPTERS.filter((a) => slow.includes(a.name)).map(run));
      this.snapshotAt = 0;
    })().finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private buildGraph() {
    const g = new Map<string, Edge[]>();
    for (const pool of this.pools) {
      if (!pool.active) continue;
      for (const a of pool.tokens)
        for (const b of pool.tokens) {
          if (a === b) continue;
          if (!g.has(a)) g.set(a, []);
          g.get(a)!.push({ pool, tokenOut: b });
        }
    }
    this.graph = g;
  }

  start() {
    if (this.timer) return;
    const loop = async () => {
      try {
        await this.refresh();
      } catch (e) {
        console.error("[registry] refresh failed:", e);
      }
      this.timer = setTimeout(loop, CONFIG.poolRefreshMs);
    };
    loop();
  }

  get refreshing(): boolean {
    return !!this.inflight;
  }

  /** Only blocks if there is no data at all; if the data is stale, the refresh runs in the background. */
  async ensureFresh() {
    if (!this.lastUpdate) return this.refresh();
    if (Date.now() - this.lastUpdate > CONFIG.poolRefreshMs * 2 && !this.inflight) void this.refresh().catch(() => {});
  }

  tokens(): string[] {
    return [...this.graph.keys()];
  }

  byDex(): Record<DexName, number> {
    const r = { yuzu: 0, meridian: 0, mosaic: 0, liquidswap: 0 } as Record<DexName, number>;
    for (const p of this.pools) r[p.dex]++;
    return r;
  }
}

export const registry = new Registry();
