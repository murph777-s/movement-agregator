import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** On-disk JSON cache (data/cache.json): pool snapshots + token metadata, so the server doesn't start from scratch. */
const FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "cache.json");

export interface DiskCache {
  tokens: Record<string, { symbol: string; name: string; decimals: number }>;
  pools?: { at: number; dex: Record<string, unknown> };
}

export const disk: DiskCache = (() => {
  try {
    if (existsSync(FILE)) {
      const c: DiskCache = { tokens: {}, ...JSON.parse(readFileSync(FILE, "utf8")) };
      // drop incomplete token entries
      for (const [k, v] of Object.entries(c.tokens)) if (typeof v?.symbol !== "string" || !Number.isFinite(v?.decimals)) delete c.tokens[k];
      return c;
    }
  } catch (e) {
    console.warn("[cache] failed to read cache, starting empty:", (e as Error).message);
  }
  return { tokens: {} };
})();

let timer: NodeJS.Timeout | undefined;
export function saveDisk() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    try {
      mkdirSync(dirname(FILE), { recursive: true });
      writeFileSync(FILE + ".tmp", JSON.stringify(disk));
      renameSync(FILE + ".tmp", FILE);
    } catch (e) {
      console.warn("[cache] write failed:", (e as Error).message);
    }
  }, 1000);
}
