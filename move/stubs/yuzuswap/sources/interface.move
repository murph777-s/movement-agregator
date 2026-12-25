// INTERFACE ONLY. Signatures copied from the on-chain Yuzuswap ABI
// (0x46566b4a16a1261ab400ab5b9067de84ba152b5eb4016b217187f2a2ca980c5a).
// Bodies are never executed; on publish, the aggregator contract is linked to the real modules.
module yuzuswap::liquidity_pool {
    use aptos_framework::object::Object;
    use aptos_framework::fungible_asset::Metadata;

    struct LiquidityPool has key {}

    #[view]
    public fun get_tokens(_pool: Object<LiquidityPool>): (Object<Metadata>, Object<Metadata>) { abort 0 }

    #[view]
    public fun quote_swap(
        _trader: address,
        _pool: Object<LiquidityPool>,
        _zero_for_one: bool,
        _is_exact_in: bool,
        _specified_amount: u64,
        _sqrt_price_limit: u128,
    ): (u64, u64, u64) { abort 0 }
}

module yuzuswap::router {
    use aptos_framework::object::Object;
    use aptos_framework::fungible_asset::FungibleAsset;
    use yuzuswap::liquidity_pool::LiquidityPool;

    public fun swap_exact_fa_for_fa(
        _trader: &signer,
        _pool: Object<LiquidityPool>,
        _token_in: FungibleAsset,
        _amount_out_min: u64,
        _sqrt_price_limit: u128,
    ): FungibleAsset { abort 0 }
}
