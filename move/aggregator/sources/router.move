/// Movement DEX Aggregator
/// Executes multi-hop + split routes across Yuzu CLMM, Meridian AMM and Mosaic AMM
/// atomically in a single transaction.
///
/// Route encoding (all vectors are flattened):
///   split_amounts[i]   : amount of token_in for path i (total must equal amount_in)
///   hop_counts[i]      : number of hops in path i
///   dex_ids[k]         : DEX for hop k (see the DEX_* constants)
///   pools[k]           : pool object address for hop k
///   hop_tokens_out[k]  : FA metadata address of the output of hop k
module aggregator::router {
    use std::signer;
    use std::vector;
    use std::option;
    use aptos_framework::object::{Self, Object};
    use aptos_framework::fungible_asset::{Self, FungibleAsset, Metadata};
    use aptos_framework::primary_fungible_store;
    use aptos_framework::coin;
    use aptos_framework::aptos_coin::AptosCoin;
    use aptos_framework::event;

    use yuzuswap::liquidity_pool::{Self as yuzu_pool, LiquidityPool as YuzuPool};
    use yuzuswap::router as yuzu_router;
    use meridian::pool::{Self as mer_pool, Pool as MerPool};
    use mosaic_amm::liquidity_pool::LiquidityPool as MosaicPool;
    use mosaic_amm::router as mosaic_router;

    // DEX IDs, must match DEX_ID in src/config.ts
    const DEX_YUZU: u8 = 1;
    const DEX_MERIDIAN_WEIGHTED: u8 = 2;
    const DEX_MERIDIAN_STABLE: u8 = 3;
    const DEX_MERIDIAN_METASTABLE: u8 = 4;
    const DEX_MOSAIC: u8 = 5;

    // Yuzu CLMM sqrt price limits
    const YUZU_MIN_SQRT_PRICE: u128 = 281480266797392;
    const YUZU_MAX_SQRT_PRICE: u128 = 5192199275492655220258463701383891;

    const MOVE_FA: address = @0xa;

    const E_LENGTH_MISMATCH: u64 = 1;
    const E_SPLIT_SUM: u64 = 2;
    const E_SLIPPAGE: u64 = 3;
    const E_UNKNOWN_DEX: u64 = 4;
    const E_EMPTY_ROUTE: u64 = 5;
    const E_TOKEN_MISMATCH: u64 = 6;
    const E_ZERO_AMOUNT: u64 = 7;

    #[event]
    struct SwapEvent has drop, store {
        sender: address,
        recipient: address,
        token_in: address,
        token_out: address,
        amount_in: u64,
        amount_out: u64,
        paths: u64,
    }

    /// Main entry: exact-in swap using a route from the backend.
    public entry fun swap(
        user: &signer,
        token_in: Object<Metadata>,
        token_out: Object<Metadata>,
        amount_in: u64,
        min_out: u64,
        recipient: address,
        split_amounts: vector<u64>,
        hop_counts: vector<u64>,
        dex_ids: vector<u8>,
        pools: vector<address>,
        hop_tokens_out: vector<address>,
    ) {
        assert!(amount_in > 0, E_ZERO_AMOUNT);
        let fa_in = withdraw_input(user, token_in, amount_in);
        let fa_out = execute_route(user, fa_in, token_out, split_amounts, hop_counts, dex_ids, pools, hop_tokens_out);
        let amount_out = fungible_asset::amount(&fa_out);
        assert!(amount_out >= min_out, E_SLIPPAGE);
        primary_fungible_store::deposit(recipient, fa_out);
        event::emit(SwapEvent {
            sender: signer::address_of(user),
            recipient,
            token_in: object::object_address(&token_in),
            token_out: object::object_address(&token_out),
            amount_in,
            amount_out,
            paths: vector::length(&split_amounts),
        });
    }

    /// Composable version for other contracts: takes an FA, returns an FA (no slippage check).
    public fun swap_fa(
        user: &signer,
        fa_in: FungibleAsset,
        token_out: Object<Metadata>,
        split_amounts: vector<u64>,
        hop_counts: vector<u64>,
        dex_ids: vector<u8>,
        pools: vector<address>,
        hop_tokens_out: vector<address>,
    ): FungibleAsset {
        execute_route(user, fa_in, token_out, split_amounts, hop_counts, dex_ids, pools, hop_tokens_out)
    }

    /// Native MOVE may still be held in a CoinStore (not yet migrated to FA),
    /// so for 0xa withdraw via coin::withdraw, which reads both.
    fun withdraw_input(user: &signer, token_in: Object<Metadata>, amount: u64): FungibleAsset {
        if (object::object_address(&token_in) == MOVE_FA) {
            coin::coin_to_fungible_asset(coin::withdraw<AptosCoin>(user, amount))
        } else {
            primary_fungible_store::withdraw(user, token_in, amount)
        }
    }

    fun execute_route(
        user: &signer,
        fa_in: FungibleAsset,
        token_out: Object<Metadata>,
        split_amounts: vector<u64>,
        hop_counts: vector<u64>,
        dex_ids: vector<u8>,
        pools: vector<address>,
        hop_tokens_out: vector<address>,
    ): FungibleAsset {
        let n = vector::length(&split_amounts);
        assert!(n > 0, E_EMPTY_ROUTE);
        assert!(n == vector::length(&hop_counts), E_LENGTH_MISMATCH);
        let total_hops = vector::length(&dex_ids);
        assert!(total_hops == vector::length(&pools), E_LENGTH_MISMATCH);
        assert!(total_hops == vector::length(&hop_tokens_out), E_LENGTH_MISMATCH);

        // validate the split amounts & total hops
        let sum: u64 = 0;
        let hop_sum: u64 = 0;
        let i = 0;
        while (i < n) {
            sum = sum + *vector::borrow(&split_amounts, i);
            hop_sum = hop_sum + *vector::borrow(&hop_counts, i);
            i = i + 1;
        };
        assert!(sum == fungible_asset::amount(&fa_in), E_SPLIT_SUM);
        assert!(hop_sum == total_hops, E_LENGTH_MISMATCH);

        let out_addr = object::object_address(&token_out);
        let acc = fungible_asset::zero(token_out);
        let cursor: u64 = 0;
        let i = 0;
        // first n-1 paths: extract their share from fa_in
        while (i + 1 < n) {
            let part = fungible_asset::extract(&mut fa_in, *vector::borrow(&split_amounts, i));
            let hops = *vector::borrow(&hop_counts, i);
            let out = run_path(user, part, cursor, hops, &dex_ids, &pools, &hop_tokens_out);
            assert!(object::object_address(&fungible_asset::metadata_from_asset(&out)) == out_addr, E_TOKEN_MISMATCH);
            fungible_asset::merge(&mut acc, out);
            cursor = cursor + hops;
            i = i + 1;
        };
        // the last path uses the remainder of fa_in
        let hops = *vector::borrow(&hop_counts, n - 1);
        let out = run_path(user, fa_in, cursor, hops, &dex_ids, &pools, &hop_tokens_out);
        assert!(object::object_address(&fungible_asset::metadata_from_asset(&out)) == out_addr, E_TOKEN_MISMATCH);
        fungible_asset::merge(&mut acc, out);
        acc
    }

    fun run_path(
        user: &signer,
        fa: FungibleAsset,
        start: u64,
        hops: u64,
        dex_ids: &vector<u8>,
        pools: &vector<address>,
        hop_tokens_out: &vector<address>,
    ): FungibleAsset {
        assert!(hops > 0, E_EMPTY_ROUTE);
        let cur = fa;
        let j = 0;
        while (j < hops) {
            let k = start + j;
            cur = swap_hop(user, cur, *vector::borrow(dex_ids, k), *vector::borrow(pools, k), *vector::borrow(hop_tokens_out, k));
            j = j + 1;
        };
        cur
    }

    fun swap_hop(user: &signer, fa_in: FungibleAsset, dex: u8, pool_addr: address, out_addr: address): FungibleAsset {
        let token_out = object::address_to_object<Metadata>(out_addr);
        let out = if (dex == DEX_YUZU) {
            let pool = object::address_to_object<YuzuPool>(pool_addr);
            let in_addr = object::object_address(&fungible_asset::metadata_from_asset(&fa_in));
            let limit = if (yuzu_zero_for_one(pool, in_addr)) YUZU_MIN_SQRT_PRICE else YUZU_MAX_SQRT_PRICE;
            yuzu_router::swap_exact_fa_for_fa(user, pool, fa_in, 0, limit)
        } else if (dex == DEX_MERIDIAN_WEIGHTED) {
            mer_pool::swap_exact_in_weighted(user, object::address_to_object<MerPool>(pool_addr), fa_in, token_out)
        } else if (dex == DEX_MERIDIAN_STABLE) {
            mer_pool::swap_exact_in_stable(user, object::address_to_object<MerPool>(pool_addr), fa_in, token_out)
        } else if (dex == DEX_MERIDIAN_METASTABLE) {
            mer_pool::swap_exact_in_metastable(user, object::address_to_object<MerPool>(pool_addr), fa_in, token_out)
        } else if (dex == DEX_MOSAIC) {
            mosaic_router::swap_exact_asset_for_asset(object::address_to_object<MosaicPool>(pool_addr), fa_in, token_out, 0)
        } else {
            abort E_UNKNOWN_DEX
        };
        assert!(object::object_address(&fungible_asset::metadata_from_asset(&out)) == out_addr, E_TOKEN_MISMATCH);
        out
    }

    fun yuzu_zero_for_one(pool: Object<YuzuPool>, token_in: address): bool {
        let (t0, _t1) = yuzu_pool::get_tokens(pool);
        object::object_address(&t0) == token_in
    }

    // ------------------------------------------------------------------
    // Views for the backend
    // ------------------------------------------------------------------

    #[view]
    /// Mosaic's router::get_amount_out is not a #[view]; wrapped here so it can be called via REST.
    public fun quote_mosaic(pool: address, token_in: address, token_out: address, amount_in: u64): u64 {
        mosaic_router::get_amount_out(
            object::address_to_object<MosaicPool>(pool),
            object::address_to_object<Metadata>(token_in),
            object::address_to_object<Metadata>(token_out),
            amount_in,
        )
    }

    #[view]
    /// Quotes a multi-hop path in a single RPC call.
    public fun quote_path(
        trader: address,
        dex_ids: vector<u8>,
        pools: vector<address>,
        hop_tokens_in: vector<address>,
        hop_tokens_out: vector<address>,
        amount_in: u64,
    ): u64 {
        let n = vector::length(&dex_ids);
        assert!(n == vector::length(&pools), E_LENGTH_MISMATCH);
        assert!(n == vector::length(&hop_tokens_in), E_LENGTH_MISMATCH);
        assert!(n == vector::length(&hop_tokens_out), E_LENGTH_MISMATCH);
        let amt = amount_in;
        let k = 0;
        while (k < n && amt > 0) {
            amt = quote_hop(
                trader,
                *vector::borrow(&dex_ids, k),
                *vector::borrow(&pools, k),
                *vector::borrow(&hop_tokens_in, k),
                *vector::borrow(&hop_tokens_out, k),
                amt,
            );
            k = k + 1;
        };
        amt
    }

    fun quote_hop(trader: address, dex: u8, pool_addr: address, in_addr: address, out_addr: address, amount: u64): u64 {
        if (dex == DEX_YUZU) {
            let pool = object::address_to_object<YuzuPool>(pool_addr);
            let zfo = yuzu_zero_for_one(pool, in_addr);
            let limit = if (zfo) YUZU_MIN_SQRT_PRICE else YUZU_MAX_SQRT_PRICE;
            let (used_in, out, _fee) = yuzu_pool::quote_swap(trader, pool, zfo, true, amount, limit);
            if (used_in < amount) 0 else out
        } else if (dex == DEX_MOSAIC) {
            quote_mosaic(pool_addr, in_addr, out_addr, amount)
        } else {
            let pool = object::address_to_object<MerPool>(pool_addr);
            let t_in = object::address_to_object<Metadata>(in_addr);
            let t_out = object::address_to_object<Metadata>(out_addr);
            let preview = if (dex == DEX_MERIDIAN_WEIGHTED) {
                mer_pool::preview_swap_exact_in_weighted(pool, t_in, t_out, amount, option::none())
            } else if (dex == DEX_MERIDIAN_STABLE) {
                mer_pool::preview_swap_exact_in_stable(pool, t_in, t_out, amount, option::none())
            } else if (dex == DEX_MERIDIAN_METASTABLE) {
                mer_pool::preview_swap_exact_in_metastable(pool, t_in, t_out, amount, option::none())
            } else {
                abort E_UNKNOWN_DEX
            };
            // SwapPreview field order: amount_in, amount_in_post_fee, amount_out, ...
            let (_a, _b, out, _c, _d, _e, _f, _g, _h, _i) = mer_pool::swap_preview_info(preview);
            out
        }
    }
}
