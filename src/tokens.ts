import { MOVE_COIN_TYPE, MOVE_FA } from "./config.js";
import { disk, saveDisk } from "./cache.js";
import { getAccountResource, isAddr, normAddr, objAddr, view } from "./rpc.js";

export interface TokenInfo {
  address: string; // FA metadata
  symbol: string;
  name: string;
  decimals: number;
}

const cache = new Map<string, Promise<TokenInfo>>();
const coinToFa = new Map<string, Promise<string | null>>();

export function getTokenInfo(addr: string): Promise<TokenInfo> {
  const a = normAddr(addr);
  let p = cache.get(a);
  if (!p) {
    p = (async () => {
      const hit = disk.tokens[a];
      if (hit) return { address: a, ...hit };
      // 1 request: the Metadata resource holds symbol, name and decimals together
      const res = (await getAccountResource<{ data: { symbol: string; name: string; decimals: number } }>(a, "0x1::fungible_asset::Metadata").catch(() => null))?.data;
      if (res && typeof res.symbol === "string" && res.decimals !== undefined) {
        disk.tokens[a] = { symbol: res.symbol, name: res.name, decimals: Number(res.decimals) };
        saveDisk();
        return { address: a, ...disk.tokens[a] };
      }
      const [[symbol], [name], [decimals]] = await Promise.all([
        view<[string]>("0x1::fungible_asset::symbol", [a], ["0x1::fungible_asset::Metadata"]),
        view<[string]>("0x1::fungible_asset::name", [a], ["0x1::fungible_asset::Metadata"]),
        view<[number]>("0x1::fungible_asset::decimals", [a], ["0x1::fungible_asset::Metadata"]),
      ]);
      disk.tokens[a] = { symbol, name, decimals: Number(decimals) };
      saveDisk();
      return { address: a, symbol, name, decimals: Number(decimals) };
    })();
    p.catch(() => cache.delete(a));
    cache.set(a, p);
  }
  return p;
}

/** Convert a coin type (e.g. 0x1::aptos_coin::AptosCoin) to its paired FA address */
export function pairedFa(coinType: string): Promise<string | null> {
  if (coinType === MOVE_COIN_TYPE) return Promise.resolve(MOVE_FA);
  let p = coinToFa.get(coinType);
  if (!p) {
    p = view<[{ vec: unknown[] }]>("0x1::coin::paired_metadata", [], [coinType])
      .then(([opt]) => (opt?.vec?.length ? objAddr(opt.vec[0]) : null))
      .catch(() => null);
    coinToFa.set(coinType, p);
  }
  return p;
}

/** Accept an FA address, coin type, or "MOVE" and return the FA address */
export async function resolveToken(input: string): Promise<string> {
  const s = input.trim();
  if (s.toUpperCase() === "MOVE") return MOVE_FA;
  if (s.includes("::")) {
    const fa = await pairedFa(s);
    if (!fa) throw new Error(`coin type ${s} has no paired FA yet`);
    return fa;
  }
  if (isAddr(s)) return normAddr(s);
  throw new Error(`unrecognized token: ${input}`);
}

export function formatUnits(v: bigint, decimals: number): string {
  const neg = v < 0n;
  let s = (neg ? -v : v).toString().padStart(decimals + 1, "0");
  const int = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return (neg ? "-" : "") + int + (frac ? "." + frac : "");
}

export function parseUnits(v: string, decimals: number): bigint {
  const [i, f = ""] = v.trim().split(".");
  if (!/^\d*$/.test(i) || !/^\d*$/.test(f)) throw new Error(`invalid number: ${v}`);
  return BigInt((i || "0") + f.padEnd(decimals, "0").slice(0, decimals));
}
