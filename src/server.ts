import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { CONFIG } from "./config.js";
import { registry } from "./registry.js";
import { listTokens, quote, status } from "./service.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const indexHtml = () => readFileSync(join(root, "public", "index.html"));

function send(res: import("node:http").ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://x");
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" });
      return res.end();
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(indexHtml());
    }
    if (url.pathname === "/api/status") return send(res, 200, status());
    if (url.pathname === "/api/tokens") return send(res, 200, await listTokens());
    if (url.pathname === "/api/pools") {
      return send(
        res,
        200,
        registry.pools.map((p) => ({ dex: p.dex, id: p.id, label: p.label, tokens: p.tokens, active: p.active })),
      );
    }
    if (url.pathname === "/api/quote") {
      const q = url.searchParams;
      const tokenIn = q.get("tokenIn"), tokenOut = q.get("tokenOut");
      if (!tokenIn || !tokenOut || !(q.get("amount") || q.get("amountRaw")))
        return send(res, 400, { error: "required parameters: tokenIn, tokenOut, amount (or amountRaw)" });
      const r = await quote({
        tokenIn,
        tokenOut,
        amount: q.get("amount") ?? undefined,
        amountRaw: q.get("amountRaw") ?? undefined,
        slippageBps: q.get("slippageBps") ? Number(q.get("slippageBps")) : undefined,
        sender: q.get("sender") ?? undefined,
        maxHops: q.get("maxHops") ? Number(q.get("maxHops")) : undefined,
      });
      return send(res, 200, r);
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: (e as Error).message });
  }
});

if (registry.restoreFromDisk()) console.log(`[registry] ${registry.pools.length} pools loaded from disk snapshot, refresh running in the background`);
registry.start();
// prepare the token list in the background as soon as the first pool data arrives
if (registry.lastUpdate) listTokens().catch(() => {});
setInterval(() => {
  if (registry.lastUpdate) listTokens().catch((e) => console.warn("[tokens]", e.message));
}, 5000);
server.listen(CONFIG.port, CONFIG.host, () => {
  console.log(`Movement aggregator running at http://localhost:${CONFIG.port}`);
  console.log(`RPC: ${CONFIG.rpc} | aggregator contract: ${CONFIG.aggregatorAddress || "(not deployed, direct-only mode)"}`);
});
