// INTERFACE ONLY. Signatures copied from the on-chain MosaicAMM ABI
// (0x26a95d4bd7d7fc3debf6469ff94837e03e887088bef3a3f2d08d1131141830d3).
module mosaic_amm::liquidity_pool {
    struct LiquidityPool has key {}
}

module mosaic_amm::router {
    use aptos_framework::object::Object;
    use aptos_framework::fungible_asset::{FungibleAsset, Metadata};
    use mosaic_amm::liquidity_pool::LiquidityPool;

    public fun swap_exact_asset_for_asset(
        _pool: Object<LiquidityPool>,
        _token_in: FungibleAsset,
        _token_out: Object<Metadata>,
        _amount_out_min: u64,
    ): FungibleAsset { abort 0 }

    public fun get_amount_out(
        _pool: Object<LiquidityPool>,
        _token_in: Object<Metadata>,
        _token_out: Object<Metadata>,
        _amount_in: u64,
    ): u64 { abort 0 }
}
