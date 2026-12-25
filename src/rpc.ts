import { AsyncLocalStorage } from "node:async_hooks";
import { CONFIG } from "./config.js";

/** Normalize a Move address to 0x + 64 lowercase hex chars */
export function normAddr(a: string): string {
  let h = a.toLowerCase().trim();
  if (h.startsWith("0x")) h = h.slice(2);
  if (!/^[0-9a-f]{1,64}$/.test(h)) throw new Error(`invalid address: ${a}`);
  return "0x" + h.padStart(64, "0");
}

export function isAddr(a: string): boolean {
  return /^0x[0-9a-fA-F]{1,64}$/.test(a.trim());
}

/** Get the address from an Object<T> value returned by a view ({inner:"0x.."}) or a string */
export function objAddr(v: unknown): string {
  if (typeof v === "string") return normAddr(v);
  if (v && typeof v === "object" && "inner" in v) return normAddr(String((v as { inner: string }).inner));
  throw new Error(`not an object address: ${JSON.stringify(v)}`);
}

// --- request scheduler: concurrency limit + adaptive rate + 2 priority levels ---
// Movement's public RPC limits requests per second. All requests go through one queue:
// high-priority requests (quotes a user is waiting on) are always served before
// background pool refreshes.
export const highPriority = new AsyncLocalStorage<boolean>();
export const runHighPriority = <T>(fn: () => Promise<T>) => highPriority.run(true, fn);

export class RpcError extends Error {
  constructor(msg: string, public status?: number, public body?: string) {
    super(msg);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let rate = CONFIG.rpcRps; // halved on every 429, slowly raised on every success (AIMD)
let nextSlot = 0;
let coolUntil = 0;
let active = 0;
let pumping = false;
const hiQ: (() => void)[] = [];
const loQ: (() => void)[] = [];

function acquire(): Promise<void> {
  return new Promise((r) => {
    (highPriority.getStore() ? hiQ : loQ).push(r);
    void pump();
  });
}
function release() {
  active--;
  void pump();
}
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while ((hiQ.length || loQ.length) && active < CONFIG.rpcConcurrency) {
      const wait = Math.max(nextSlot, coolUntil) - Date.now();
      if (wait > 0) await sleep(wait);
      const next = hiQ.shift() ?? loQ.shift();
      if (!next) break;
      nextSlot = Date.now() + 1000 / rate;
      active++;
      next();
    }
  } finally {
    pumping = false;
  }
}
const onOk = () => (rate = Math.min(CONFIG.rpcRps, rate + 0.05));
const on429 = () => (rate = Math.max(0.5, rate / 2));

async function request<T>(path: string, init?: RequestInit, retries = 6): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      await acquire();
      try {
        const res = await fetch(CONFIG.rpc + path, {
          ...init,
          signal: AbortSignal.timeout(CONFIG.rpcTimeoutMs),
          headers: { "content-type": "application/json", accept: "application/json", ...(init?.headers || {}) },
        });
        const text = await res.text();
        if (res.status === 429) on429();
        else if (res.ok) onOk();
        if (res.status === 429 || res.status >= 500) throw new RpcError(`RPC ${res.status}`, res.status, text);
        if (!res.ok) throw new RpcError(`RPC ${res.status}: ${text.slice(0, 300)}`, res.status, text);
        return JSON.parse(text) as T;
      } finally {
        release();
      }
    } catch (e) {
      // 4xx other than 429 = permanent error (e.g. view abort), don't retry
      if (e instanceof RpcError && e.status && e.status < 500 && e.status !== 429) throw e;
      lastErr = e;
      const backoff = Math.min(500 * 2 ** i, 8000) * (0.75 + Math.random() * 0.5);
      if (e instanceof RpcError && e.status === 429) coolUntil = Math.max(coolUntil, Date.now() + backoff / 2);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

/** Call a #[view] function via POST /v1/view */
export async function view<T = unknown[]>(fn: string, args: unknown[] = [], typeArgs: string[] = []): Promise<T> {
  return request<T>("/view", {
    method: "POST",
    body: JSON.stringify({ function: fn, type_arguments: typeArgs, arguments: args }),
  });
}

/** Simulate a transaction without a signature (used to check route output before sending) */
export async function simulateRaw(body: unknown): Promise<any> {
  return request("/transactions/simulate?estimate_gas_unit_price=true&estimate_max_gas_amount=true", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function getAccountResource<T = any>(addr: string, type: string): Promise<T | null> {
  try {
    return await request<T>(`/accounts/${addr}/resource/${encodeURIComponent(type)}`);
  } catch (e) {
    if (e instanceof RpcError && e.status === 404) return null;
    throw e;
  }
}

export async function getAccountResources(addr: string, limit = 100): Promise<{ type: string; data: any }[]> {
  return request(`/accounts/${addr}/resources?limit=${limit}`);
}

/** Run many promises and ignore the ones that fail (with a log) */
export async function settle<T>(items: Promise<T>[], label: string): Promise<T[]> {
  const out = await Promise.allSettled(items);
  const ok: T[] = [];
  let fail = 0;
  let first: unknown;
  for (const r of out) {
    if (r.status === "fulfilled") ok.push(r.value);
    else {
      fail++;
      first ??= r.reason;
    }
  }
  if (fail) console.warn(`[${label}] ${fail} of ${items.length} calls failed; example: ${(first as Error)?.message ?? first}`);
  return ok;
}
