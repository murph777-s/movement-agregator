# Movement Aggregator

DEX aggregator for Movement Network. The router reads pools directly from on-chain:

| DEX | Package (mainnet) | Pool types | Quotes |
|---|---|---|---|
| Yuzu | `0x46566b4a…80c5a` (Yuzuswap) | CLMM | `liquidity_pool::quote_swap` (on-chain view, exact) |
| Meridian | `0xfbdb3da7…c9d54` (MeridianAmm) | weighted / stable / metastable, can hold >2 assets | `pool::preview_swap_exact_in_*` (on-chain view, exact) |
| Mosaic AMM | `0x26a95d4b…830d3` (MosaicAMM) | volatile & stable | local estimate → exact via `quote_mosaic` once the contract is deployed |
| Liquidswap v0.5 | `0xd5367fdf…02500` (Liquidswapv05), pools at `0x3851f155…97cf3`, router `0x97529f5d…bc90` (MultiRouter) | volatile & stable (coin pools `<X, Y, Curve>`) | MultiRouter `views::get_amount_out` (on-chain view, exact) |

All addresses, function names and signatures come from the on-chain ABI (`/v1/accounts/{addr}/module/{name}`).

## How it works

1. **Discovery** (every `POOL_REFRESH_MS`): fetch all pools + reserves from the 4 DEXes and build the token graph.
2. **Route search**: beam search up to 3 hops using off-chain estimates (CPMM, Solidly stable, Balancer weighted, Curve stable, CLMM virtual reserves).
3. **Exact quotes**: the top 12 candidates are re-quoted via on-chain views.
4. **Split**: up to 3 paths that don't share pools; output curves are sampled on-chain (25/50/75/100%) and allocated greedily in 5% steps. A split is only used if the result is ≥0.1% better.
5. **Execution**:
   - Single-DEX route → that DEX's own entry function (Yuzu multi-hop, Liquidswap up to 4 hops via MultiRouter, Meridian & Mosaic single-hop). **Works without deploying anything.**
   - Cross-DEX / split route → the `aggregator::router::swap` contract, atomic in 1 tx, with `min_out` checked at the end.

## Running (on a VPS)

```bash
npm install
cp .env.example .env
npm run pools                           # check that all pools are readable
npm run quote -- MOVE <token-fa-address> 10
npm start                               # UI + API at http://localhost:8787
```

Tokens can be given as `MOVE`, an FA metadata address (`0x…`), or a coin type (`0x…::module::Coin`).

## Deploying the aggregator contract (for cross-DEX routes)

Requires the Movement CLI (or Aptos CLI ≤ 3.5, per the Movement docs).

```bash
cd move/aggregator
movement init --network custom --rest-url https://mainnet.movementnetwork.xyz/v1   # only once
movement move compile --named-addresses aggregator=default
movement move publish --named-addresses aggregator=default
```

Then set `AGGREGATOR_ADDRESS=0x<your account address>` in `.env` and restart. After that:
- cross-DEX + split routes are enabled,
- Mosaic gets exact quotes via `router::quote_mosaic`,
- multi-hop paths are quoted in 1 RPC call via `router::quote_path`.

**About the `move/stubs` folder**: it contains the interfaces (signatures only) of Yuzu, Meridian and Mosaic so the contract can compile. The stubs are not published; on publish, the chain links to the real modules. The package names in the stubs (`Yuzuswap`, `MeridianAmm`, `MosaicAMM`) deliberately match the on-chain ones because they are checked at publish time. If publishing fails with `LINKER_ERROR`, a stub signature differs from the on-chain one: compare it with the ABI in the explorer.

If the `movement` rev of the `AptosFramework` dependency can't be found, switch to the rev used in the latest Movement docs.

## API

| Endpoint | Description |
|---|---|
| `GET /api/status` | pool count per DEX, refresh status, whether the contract is active |
| `GET /api/tokens` | all tokens with active pools |
| `GET /api/pools` | raw pool list |
| `GET /api/quote?tokenIn=&tokenOut=&amount=&slippageBps=50&sender=0x…` | best route + ready-to-sign payload |

The `quote` response contains `best` (the best route overall) and `executable` (the best one that can be sent right now). Without the contract, the two may differ. The `payload` (`function`, `typeArguments`, `functionArguments`) can be passed directly to a wallet (`signAndSubmitTransaction({ payload })`) or to `transaction.build.simple` in `@aptos-labs/ts-sdk`.

## Swapping from the CLI

```bash
# PRIVATE_KEY in .env
npm run swap -- MOVE 0x<token> 5 --slippage 50         # simulate only
npm run swap -- MOVE 0x<token> 5 --slippage 50 --yes   # send
```

## Notes & limitations

- **Not tested live yet**: the code is written and typechecked, and the router logic was tested with mock pools, but it has never been run against mainnet. Start with `npm run pools`, then a small swap.
- The Move contract has not been compiled yet; the first compile may need small fixes.
- Mosaic's local estimate uses a fee denominator of 10000 (a constant in its bytecode). Until the contract is deployed, Mosaic numbers are estimates; transactions are still safe because `min_out` is checked on-chain (if the estimate is off, the tx reverts rather than losing funds).
- Meridian's entry function has no `recipient` parameter: swap output goes to the sender.
- Swapping MOVE as input directly on Meridian (without the contract) may fail if your MOVE balance is still in the old CoinStore. Going through the aggregator contract is safe because it uses `coin::withdraw`.
- **Liquidswap**: its pools are based on generic coins, so the aggregator contract can't call them (static type arguments are required). As a result, Liquidswap routes always stay *entirely* on Liquidswap (never mixed with other DEXes and never part of a split) and are executed via `MultiRouter::router::fa_swap_exact_coin_for_coin_x{1..4}`, which wraps/unwraps FAs (USDC.e, WETH.e, …) automatically. Output goes to the sender (there is no recipient parameter). Its liquidity is very small, so it usually only wins for small amounts. Liquidswap v1 (Liquidity Book) is not included: it is nearly empty and its quote views abort.
- **Other DEXes** (Razor DEX, Interest, the old Warpgate): their volume is close to zero on DefiLlama, so they are not included yet. To add one, create a new adapter in `src/dexes/` that implements `DexAdapter`, register it in `src/registry.ts`, then add a `DEX_*` branch in `router.move`.
- Mosaic is itself an aggregator. What is integrated here is Mosaic's AMM pools (its own liquidity), not Mosaic's aggregator routes.
