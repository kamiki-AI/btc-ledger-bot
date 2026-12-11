# Trading Strategy — BTC Ledger Bot

## 1. Objective & Market Constraints

The `btc-ledger/v1` harness evaluates bots over 288 consecutive 15-minute candles (72 hours) trading `ETH`, `SOL`, and `RAY` quoted in `pBTC` ($10^{-12}$ BTC), starting with `1.0 BTC`. Each buy or sell incurs a `0.30%` (`30 bps`) fee, and orders fill at the next step's open price. Entries are ranked by:

$$\text{Score} = \left\lfloor \text{Final\_BTC} \times (1 - \text{Worst\_Drawdown}) \right\rfloor$$

with a hard compliance requirement of `trades >= 1`.

Because a round-trip trade costs `0.60%` in fees and drawdowns penalize the entire final balance multiplicatively, overtrading in flat, whipsaw, or bearish markets destroys both final BTC and the drawdown-adjusted score. Cash (`BTC`) itself has zero fee and zero drawdown.

## 2. Exact `BigInt` Portfolio, Step Alignment & Order Mirror

To maintain exact parity with `LedgerEngine` and avoid rejected orders (`insufficient_btc`, `no_position`, `after_end`), the bot mirrors ledger state in `BigInt`:
- **UTC Window Alignment**: Computes `windowStartMs` on the first received candle by aligning down to the preceding 12-hour UTC boundary (`00:00Z` / `12:00Z`), so `stepIndex = Math.round((ts - windowStartMs) / STEP_MS) - 1` stays exact even if leading steps (`0..4`) have missing candles. Suppresses all new orders on `stepIndex >= 287`.
- **Exact Fill & Gap Pruning**: Settles previous-step fills at each asset's incoming `open` price using exact `30 bps` integer floor arithmetic (`(x * 9970n) / 10000n`), prunes any earlier-ordered pending orders (`assetIndex(p.asset) < assetIndex(asset)`) that missed a candle at step `t`, and clears `safeguardBuy` on dropped or zero-quantity buys.
- **Zero-Drift Buy Guard**: If `prevStepPending.length > 0` after settling the current asset (meaning a later-ordered asset at step `t` has an unsettled fill whose open price is not yet known), the bot waits one bar before opening any new buy order so equity, cash balance, and spend never drift from `LedgerEngine`.
- **Net Exposure Accounting**: `totalOpenExposureRatio` adds pending current-step buy amounts and subtracts pending current-step sell values to prevent double-counting exiting positions.

## 3. Signal & Chop-Filtering Architecture

New speculative entries require `n >= 40` closes, `cooldown === 0`, `portfolioDD < 0.022`, and alignment across four filters:

1. **Macro Regime Alignment (`EMA(36)` vs `EMA(72)`)**:
   - `EMA(36) > EMA(72)`, `close > EMA(72) * 1.004`, and the 24-bar `EMA(72)` slope (`emaLong[L - 1] / emaLong[L - 25] - 1`) `>= 0`. This keeps capital in BTC during sustained downtrends and bear-market dead-cat bounces.
2. **Short-Term Trend Confirmation (`EMA(12)` vs `EMA(36)`)**:
   - `EMA(12) > EMA(36) * 1.0012`, `close > EMA(12)`, and the 8-bar `EMA(36)` slope (`emaSlow[L - 1] / emaSlow[L - 9] - 1`) `> 0.0008`.
3. **Fee- and Volatility-Adjusted Momentum Hurdle**:
   - Both 24-bar (6h) return (`> 0.013 + 1.8 * sigma`) and 36-bar (9h) return (`> 0.016 + 2.2 * sigma`) must clear fee + noise thresholds, where `sigma` is the 24-bar realized 15-minute log-return volatility.
4. **Kaufman Efficiency Ratio (Chop Filter) & Anti-Chase Guard**:
   - Requires directional path efficiency `ER(24) >= 0.34` and `ER(32) >= 0.32` (`|net move| / sum(|step moves|)`) to filter out periodic whipsaw and sideways chop.
   - Rejects entries on sharp down-bars (`barRet <= -0.003`), single-bar spikes (`barRet >= max(0.014, 2.8 * sigma)`), or overextension (`close >= EMA(36) * 1.055`).

## 4. Breadth Sizing, Portfolio Drawdown Governor & Exit Controls

- **Breadth-Aware Volatility Sizing**: `bullishBreadth()` counts assets with `closes.length >= 36`, `close > EMA(72) * 1.003`, and `EMA(12) > EMA(36) * 1.0005`. Position size scales inversely with realized volatility (`Math.round(0.13 / Math.max(0.003, sigma))`), capped at `36%` when `breadth >= 2` or `26%` when `breadth < 2` (minimum `20%`).
- **Portfolio Drawdown Governor & Exposure Cap**:
  - Updates `peakEquity` whenever `prevStepPending.length === 0`.
  - If `portfolioDD >= 0.012` (`1.2%`), new entry size is capped at `22%`; if `portfolioDD >= 0.022` (`2.2%`), all new speculative entries are halted.
  - Combined portfolio exposure is capped at `70%` (preserving `>= 30%` BTC cash reserve) and bounded by `exactAvailableBuyPct(eq)`.
- **Asymmetric Exit Rules**:
  - **Hard Stop-Loss**: `pnlFromEntry <= -Math.max(0.018, Math.min(0.032, 4.5 * sigma))`.
  - **Tiered Trailing Stop**: `ddFromPeak >= trailStop`, where `trailStop` tightens from `Math.max(0.022, Math.min(0.035, 5.0 * sigma))` initially to `Math.max(0.018, Math.min(0.030, 4.4 * sigma))` once `peakGain >= 0.015`, and `Math.max(0.015, Math.min(0.025, 3.6 * sigma))` once `peakGain >= 0.035`.
  - **Trend Breakdown**: `holdBars >= 10` with `EMA(12) < EMA(36) * 0.997` and `close < EMA(36) * 0.995`.
  - **Cooldown**: Every full exit sets `cooldown = 8` (with `justClosed = true`), blocking re-entry on that asset for 8 full subsequent bars.

## 5. Minimum 1-Trade Compliance Safeguard

If `filledTrades === 0` during `278 <= stepIndex <= 286` (with no open position, no pending buy, and `prevStepPending.length === 0`), the bot buys `20%` of the lowest-volatility asset (or any available asset by `stepIndex >= 284`) and exits `100%` on the next filled bar (`st.safeguardBuy`), guaranteeing `trades >= 1` (`compliant = true`) with minimal fee drag (`~0.12%`).

## 6. Limitations

- Strict trend, efficiency, and macro-regime filters intentionally sit out short 1–2 hour spikes and bear bounces, accepting a small delay at the start of sudden V-shaped reversals.
- While the `278..286` safeguard tolerates up to 5 missing steps at either end of the window, an unprecedented outage spanning steps `278..286` continuously would prevent execution before step `287`.
