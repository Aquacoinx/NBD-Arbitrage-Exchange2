/// <reference lib="deno.ns" />

/**
 * Documented Pons V2 bonding-curve event ABI fallback.
 * This is event-signature metadata only; it is not a verified full contract ABI
 * and cannot by itself prove fee-recipient roles or storage attribution.
 */
export const PONS_V2_CURVE_EVENT_ABI = [
  "event CurveBuy(address indexed buyer,address indexed recipient,uint256 quoteIn,uint256 tokensOut,uint256 fee,uint256 tax)",
  "event CurveSell(address indexed seller,address indexed recipient,uint256 tokensIn,uint256 quoteOut,uint256 fee,uint256 tax)",
  "event SnipeTaxCharged(address indexed recipient,uint256 amount)",
  "event SnipeTaxExempted(address indexed recipient)",
  "event FeesSwept(uint256 amount0,uint256 amount1,uint256 amount2)",
  "event CurveBuyRefunded(address indexed recipient,uint256 amount)",
  "event CurveCompleted(address recipient,uint256 quoteOut,uint256 tokenOut)",
  "event BuybackLocked(uint256 amount,uint256 unlockTime)",
  "event Initialized(address indexed sender)",
] as const;

export const PONS_V2_CURVE_EVENT_TOPICS = {
  CurveBuy: "0xec36bf571f136799e8dc0b0b8bea4b04d8bd3d43de838aab0d5fc21d4cbfc455",
  CurveSell: "0x8113d738abdcb6b38357e9d53a54a7157861a09031b453651f0fe7fe151f59df",
  SnipeTaxCharged: "0x3bc39a5562b28f5fe8f36cecabfbaa12bb969acf05717994709225fc412a9934",
  SnipeTaxExempted: "0xe4b7e48fbd47c2f602bacadee76ad33b16542ddb4997cfc0de04c311adcfa8c7",
  FeesSwept: "0x9f4cd7c4ed99d08a797804560c9c5d71d2cf7e101f2e3b5e7d1ca8a24c370e4f",
  CurveBuyRefunded: "0xa69e8258ccc7b9bbb70ab953fc2d1062b4ee28b8ca827534097e1732e87b0262",
  CurveCompleted: "0xf8d37a90738ae063b8b8058b66f5880cf3cf7ab0c5d4fa78219696591dfbfb67",
  BuybackLocked: "0x5feba9b0d52c92ada4b9c571c2bee52390c54f2947208ab250221e6ee32f12ff",
  Initialized: "0x908408e307fc569b417f6cbec5d5a06f44a0a505ac0479b47d421a4b2fd6a1e6",
} as const;

/** Minimal Pons V2 bonding-curve trade ABI used only for eth_call/estimateGas quotes. */
export const PONS_V2_CURVE_TRADE_ABI = [
  "function buy(uint256 quoteIn,uint256 minTokensOut,address recipient) payable returns (uint256 tokensOut)",
  "function sell(uint256 tokensIn,uint256 minQuoteOut,address recipient) returns (uint256 quoteOut)",
] as const;

/** Pons V2 factory lifecycle topics; phase decisions must use these events, not reserve balance alone. */
export const PONS_V2_FACTORY_LIFECYCLE_TOPICS = {
  LaunchSwept: "0xcdb72f157fd3666758a6ce201387ffb52038c7562e4fff352828da1096c4b6b4",
  PoolGraduated: "0x0a44ef75df69c534f43cd6c1aa3ef8983065fe5fe79ef9e79f6494e6f258c259",
  GraduationTokensPermanentlyLocked: "0xa0a18f5bf205becee8b268d7cf69addab8548ae8ef361791464cf0e0e17c1361",
  LaunchForceSwept: "0x52c1a28345695afc7f6b7629133124dec5d61ee745affd65e4fd2a776bc05840",
  LaunchGraduationRescued: "0x7017304fdd491394686dce984eac721f0be1a22228346210f16694772bde44ca",
} as const;

/** Pons V2 graduated-pool hook events; fee/tax evidence comes from the hook, not PoolKey.fee. */
export const PONS_V2_HOOK_EVENT_ABI = [
  "event PoolRegistered(bytes32 indexed poolId,address memecoin,address quoteToken,address creator)",
  "event HookFeeCollected(bytes32 indexed poolId,address currency,uint256 feeAmount,uint256 taxAmount)",
  "event PoolFeesSwept(bytes32 indexed poolId,uint256 amount0,uint256 amount1,uint256 amount2,uint256 amount3)",
] as const;
export const PONS_V2_HOOK_EVENT_TOPICS = {
  PoolRegistered: "0x01bf263a1db1652580721573296e1a1fa70b3d4c87f61d02a69c4e1109d2d573",
  HookFeeCollected: "0xc532c43b3423e14ef72748f1c8291238829ca0af8ba9b67975ad1483485a4b4d",
  PoolFeesSwept: "0x2f3c43579b9064b6f28edcf41608f3815792d274a56afe024359703cb4ea9b30",
} as const;
