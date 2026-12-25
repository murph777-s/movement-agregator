/**
 * Off-chain estimation formulas. Used to filter route candidates quickly.
 * Final numbers are always re-checked via on-chain views / simulation before execution.
 */

/** Constant product x*y=k with fee (bigint, full precision) */
export function cpmmOut(reserveIn: bigint, reserveOut: bigint, amountIn: bigint, feeNum: bigint, feeDen: bigint): bigint {
  if (reserveIn <= 0n || reserveOut <= 0n || amountIn <= 0n) return 0n;
  const inAfterFee = amountIn * (feeDen - feeNum);
  return (inAfterFee * reserveOut) / (reserveIn * feeDen + inAfterFee);
}

/** Liquidswap/Solidly-style stable curve: x^3*y + x*y^3 = k (float) */
export function solidlyStableOut(
  reserveIn: bigint,
  reserveOut: bigint,
  amountIn: bigint,
  scaleIn: bigint,
  scaleOut: bigint,
  feeNum: bigint,
  feeDen: bigint,
): bigint {
  if (reserveIn <= 0n || reserveOut <= 0n || amountIn <= 0n) return 0n;
  const sIn = Number(scaleIn), sOut = Number(scaleOut);
  const x = Number(reserveIn) / sIn;
  const y = Number(reserveOut) / sOut;
  const dx = (Number(amountIn) * Number(feeDen - feeNum)) / Number(feeDen) / sIn;
  const k = x ** 3 * y + x * y ** 3;
  const x1 = x + dx;
  let y1 = y;
  for (let i = 0; i < 64; i++) {
    const f = x1 ** 3 * y1 + x1 * y1 ** 3 - k;
    const df = x1 ** 3 + 3 * x1 * y1 * y1;
    const next = y1 - f / df;
    if (!isFinite(next)) break;
    if (Math.abs(next - y1) < 1e-15 * Math.max(1, y1)) { y1 = next; break; }
    y1 = next;
  }
  const out = (y - y1) * sOut;
  return out > 0 ? BigInt(Math.floor(out * 0.999999)) : 0n; // slightly conservative
}

/** Balancer-style weighted pool (float) */
export function weightedOut(balIn: bigint, balOut: bigint, wIn: number, wOut: number, amountIn: bigint, feeBps: number): bigint {
  if (balIn <= 0n || balOut <= 0n || amountIn <= 0n || wIn <= 0 || wOut <= 0) return 0n;
  const ai = Number(amountIn) * (1 - feeBps / 10000);
  const bi = Number(balIn), bo = Number(balOut);
  const out = bo * (1 - Math.pow(bi / (bi + ai), wIn / wOut));
  return out > 0 ? BigInt(Math.floor(out * 0.999999)) : 0n;
}

/**
 * Multi-asset StableSwap (Curve) in normalized units (float).
 * balances are already normalized to the same decimals.
 */
export function curveStableOut(balances: number[], i: number, j: number, dxNorm: number, amp: number, feeBps: number): number {
  const n = balances.length;
  if (n < 2 || dxNorm <= 0 || balances.some((b) => b <= 0)) return 0;
  const D = curveD(balances, amp);
  const x = balances.slice();
  x[i] += dxNorm * (1 - feeBps / 10000);
  const y = curveY(x, j, D, amp);
  const dy = balances[j] - y;
  return dy > 0 ? dy * 0.999999 : 0;
}

function curveD(xp: number[], amp: number): number {
  const n = xp.length;
  const S = xp.reduce((a, b) => a + b, 0);
  if (S === 0) return 0;
  const Ann = amp * n ** n;
  let D = S;
  for (let k = 0; k < 255; k++) {
    let Dp = D;
    for (const x of xp) Dp = (Dp * D) / (x * n);
    const prev = D;
    D = ((Ann * S + Dp * n) * D) / ((Ann - 1) * D + (n + 1) * Dp);
    if (Math.abs(D - prev) <= 1e-12 * D) break;
  }
  return D;
}

function curveY(xp: number[], j: number, D: number, amp: number): number {
  const n = xp.length;
  const Ann = amp * n ** n;
  let c = D, S = 0;
  for (let k = 0; k < n; k++) {
    if (k === j) continue;
    S += xp[k];
    c = (c * D) / (xp[k] * n);
  }
  c = (c * D) / (Ann * n);
  const b = S + D / Ann;
  let y = D;
  for (let k = 0; k < 255; k++) {
    const prev = y;
    y = (y * y + c) / (2 * y + b - D);
    if (Math.abs(y - prev) <= 1e-12 * y) break;
  }
  return y;
}

/** CLMM: estimate using virtual reserves at the active tick (accurate for small orders) */
export function clmmOut(sqrtPriceX: bigint, liquidity: bigint, q: number, zeroForOne: boolean, amountIn: bigint, feeRate: number, feeDen: number): bigint {
  if (liquidity <= 0n || sqrtPriceX <= 0n || amountIn <= 0n) return 0n;
  const sp = Number(sqrtPriceX) / 2 ** q;
  const L = Number(liquidity);
  const x = L / sp; // virtual reserve of token0
  const y = L * sp; // virtual reserve of token1
  const ai = Number(amountIn) * (1 - feeRate / feeDen);
  const out = zeroForOne ? (ai * y) / (x + ai) : (ai * x) / (y + ai);
  return out > 0 ? BigInt(Math.floor(out * 0.999)) : 0n;
}
