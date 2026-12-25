// INTERFACE ONLY. Signatures copied from the on-chain MeridianAmm ABI
// (0xfbdb3da73efcfa742d542f152d65fc6da7b55dee864cd66475213e4be18c9d54::pool).
module meridian::pool {
    use std::option::Option;
    use aptos_framework::object::Object;
    use aptos_framework::fungible_asset::{FungibleAsset, Metadata};

    struct Pool has key {}
    struct SwapPreview has drop {}

    public fun swap_exact_in_weighted(_s: &signer, _pool: Object<Pool>, _fa: FungibleAsset, _out: Object<Metadata>): FungibleAsset { abort 0 }
    public fun swap_exact_in_stable(_s: &signer, _pool: Object<Pool>, _fa: FungibleAsset, _out: Object<Metadata>): FungibleAsset { abort 0 }
    public fun swap_exact_in_metastable(_s: &signer, _pool: Object<Pool>, _fa: FungibleAsset, _out: Object<Metadata>): FungibleAsset { abort 0 }

    #[view]
    public fun preview_swap_exact_in_weighted(_pool: Object<Pool>, _in: Object<Metadata>, _out: Object<Metadata>, _amount: u64, _trader: Option<address>): SwapPreview { abort 0 }
    #[view]
    public fun preview_swap_exact_in_stable(_pool: Object<Pool>, _in: Object<Metadata>, _out: Object<Metadata>, _amount: u64, _trader: Option<address>): SwapPreview { abort 0 }
    #[view]
    public fun preview_swap_exact_in_metastable(_pool: Object<Pool>, _in: Object<Metadata>, _out: Object<Metadata>, _amount: u64, _trader: Option<address>): SwapPreview { abort 0 }

    public fun swap_preview_info(_p: SwapPreview): (u64, u64, u64, u128, u128, u64, u64, u64, u64, u64) { abort 0 }
}
