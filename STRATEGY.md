# Strategy: Volatility-Adjusted Multi-Horizon Trend Following with Drawdown Control

## Objective
Maximize `score = Final_BTC * (1 - worst_drawdown)` on 15-minute BTC-quoted candles (`ETH`, `SOL`, `RAY`) subject to a `0.3%` per-side (`0.6%` round-trip) trading fee and the minimum `1` filled-trade requirement.

## Core Design
1. **Exact Integer Portfolio Accounting**
   - Tracks `btcCash` (`pBTC`), held asset quantities (`10^-12` units), and pending orders locally using `BigInt` matching the `btc-ledger/v1` engine, avoiding rejected buys (`insufficient_btc`) or invalid sells.
2. **Efficiency-Filtered Multi-Horizon Entries**
   - Avoids both 1-bar noise and oscillating whipsaw regimes using Kaufman's 16-bar Efficiency Ratio (`ER >= 0.30`), multi-horizon EMA alignment (`EMA(12) > EMA(36)`, macro filter `EMA(36) >= 0.998 * EMA(72)`), and a volatility-adjusted 16-bar return hurdle above the `0.6%` round-trip fee, while rejecting vertical exhaustion spikes (`>= 2.2%`).
3. **Drawdown-First Position Sizing & Exits**
   - Scales allocation (`20%–45%`) inversely to realized EWMA volatility (`volEma`) and caps concurrent holdings at `2` assets so BTC cash cushions sudden reversals.
   - Exits quickly via volatility-scaled hard stop-loss (`~1.5%–3.2%`), trailing profit stop once above `+1.2%`, or EMA trend break, followed by a `6–10` bar cooldown to prevent whipsaw fee bleed.
   - Suppresses new entries in the final 14 steps (`step >= 274`) where runway is insufficient to recover fees.
4. **Minimum-Trade Eligibility Safeguard**
   - In prolonged altcoin bear markets where no high-conviction trend signal fires, opens a single minimal `20%` position around step `248–250` and closes cleanly after 2 steps unless profitable, ensuring at least `1` filled trade with minimal fee drag (`~0.12%` of total equity).
5. **Strict Determinism**
   - Uses zero randomness, zero wall-clock reads, and zero network/external dependencies.
