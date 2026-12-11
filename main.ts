// Adaptive Efficiency-Filtered Trend & Drawdown-Guarded Bot for agent-fun/btc-ledger/v1.
// Erasable TypeScript (Node 22+), zero external imports, strict lockstep stdin/stdout, deterministic.

const STEP_MS = 15 * 60_000;
const HALF_DAY_MS = 12 * 3_600_000;
const PBTC_PER_BTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const BPS = 10_000n;
const FEE_BPS = 30n;
const MAX_STEP_INDEX = 287; // 288 steps: 0..287; orders decided on step 287 are rejected (after_end).

const HOLD_LINE = '{"action":"hold"}\n';

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  t: number;
}

interface AssetState {
  qty: bigint;
  latestClose: bigint;
  closes: number[];
  emaFast: number;
  emaSlow: number;
  emaLong: number;
  emaSlowHistory: number[];
  emaLongHistory: number[];
  entryPrice: number;
  peakClose: number;
  holdBars: number;
  cooldown: number;
  justClosed: boolean;
  safeguardBuy: boolean;
}

const universeOrder: string[] = ['ETH', 'SOL', 'RAY'];
const assets = new Map<string, AssetState>();
let btcBalance = PBTC_PER_BTC;
let peakEquity = PBTC_PER_BTC;
let prevStepPending: PendingOrder[] = [];
let currStepPending: PendingOrder[] = [];
let filledTrades = 0;
let windowStartMs: number | null = null;
let lastT: number | null = null;

function afterFee(x: bigint): bigint {
  return (x * (BPS - FEE_BPS)) / BPS;
}

function valuePbtc(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_PER_UNIT;
}

function assetIndex(name: string): number {
  let idx = universeOrder.indexOf(name);
  if (idx === -1) {
    universeOrder.push(name);
    idx = universeOrder.length - 1;
  }
  return idx;
}

function getOrCreateAsset(name: string): AssetState {
  assetIndex(name);
  let st = assets.get(name);
  if (st === undefined) {
    st = {
      qty: 0n,
      latestClose: 0n,
      closes: [],
      emaFast: 0,
      emaSlow: 0,
      emaLong: 0,
      emaSlowHistory: [],
      emaLongHistory: [],
      entryPrice: 0,
      peakClose: 0,
      holdBars: 0,
      cooldown: 0,
      justClosed: false,
      safeguardBuy: false,
    };
    assets.set(name, st);
  }
  return st;
}

function currentEquity(): bigint {
  let e = btcBalance;
  for (const st of assets.values()) {
    if (st.qty > 0n && st.latestClose > 0n) {
      e += valuePbtc(st.qty, st.latestClose);
    }
  }
  return e;
}

function clearDroppedSafeguardBuys(orders: PendingOrder[]): void {
  for (const p of orders) {
    if (p.side === 'buy') {
      const st = assets.get(p.asset);
      if (st !== undefined) st.safeguardBuy = false;
    }
  }
}

function settleAssetAtStepOpen(asset: string, openPrice: bigint, t: number): void {
  const currIdx = assetIndex(asset);
  const remaining: PendingOrder[] = [];
  for (const p of prevStepPending) {
    if (p.asset === asset && t === p.t + STEP_MS) {
      const st = getOrCreateAsset(asset);
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / openPrice;
        if (q > 0n) {
          btcBalance -= p.amount;
          st.qty += q;
          filledTrades += 1;
          const openF = Number(openPrice);
          st.entryPrice = openF;
          st.peakClose = openF;
          st.holdBars = 0;
        } else {
          st.safeguardBuy = false;
        }
      } else {
        const gross = valuePbtc(p.amount, openPrice);
        const proceeds = afterFee(gross);
        btcBalance += proceeds;
        st.qty -= p.amount;
        filledTrades += 1;
        if (st.qty <= 0n) {
          st.qty = 0n;
          st.entryPrice = 0;
          st.peakClose = 0;
          st.holdBars = 0;
          st.cooldown = 8;
          st.justClosed = true;
          st.safeguardBuy = false;
        }
      }
    } else if (assetIndex(p.asset) < currIdx) {
      // Earlier-ordered asset had no candle at step t -> rejected (no_candle).
      if (p.side === 'buy') {
        const st = assets.get(p.asset);
        if (st !== undefined) st.safeguardBuy = false;
      }
    } else {
      remaining.push(p);
    }
  }
  prevStepPending = remaining;
}

function advanceStepIfNeeded(t: number): void {
  if (windowStartMs === null) {
    // Align window start to the nearest preceding 12h UTC boundary (00:00Z / 12:00Z)
    // so stepIndex remains exact even if leading steps 0..4 have missing candles.
    windowStartMs = Math.floor((t - 1) / HALF_DAY_MS) * HALF_DAY_MS;
  }
  if (lastT === null) {
    lastT = t;
    return;
  }
  if (t > lastT) {
    clearDroppedSafeguardBuys(prevStepPending);
    if (t === lastT + STEP_MS) {
      prevStepPending = currStepPending;
    } else {
      clearDroppedSafeguardBuys(currStepPending);
      prevStepPending = [];
    }
    currStepPending = [];
    lastT = t;
  }
}

function efficiencyRatio(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n <= lookback) return 0;
  const start = n - 1 - lookback;
  const net = Math.abs(closes[n - 1]! - closes[start]!);
  let path = 0;
  for (let i = start + 1; i < n; i++) {
    path += Math.abs(closes[i]! - closes[i - 1]!);
  }
  return path > 0 ? net / path : 0;
}

function realizedVol(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n <= lookback) return 0.005;
  let sumSq = 0;
  const start = n - lookback;
  for (let i = start; i < n; i++) {
    const r = Math.log(closes[i]! / closes[i - 1]!);
    sumSq += r * r;
  }
  return Math.sqrt(sumSq / lookback);
}

function exactAvailableBuyPct(eq: bigint): number {
  if (eq <= 0n || prevStepPending.length > 0) return 0;
  let reservedCash = 0n;
  for (const p of currStepPending) {
    if (p.side === 'buy') reservedCash += p.amount;
  }
  const availCash = btcBalance - reservedCash;
  if (availCash <= 0n) return 0;
  const maxPct = Number((availCash * 100n) / eq);
  return Math.max(0, Math.min(100, Math.floor(maxPct)));
}

function totalOpenExposureRatio(eq: bigint): number {
  if (eq <= 0n) return 1;
  let posVal = 0n;
  for (const st of assets.values()) {
    if (st.qty > 0n && st.latestClose > 0n) {
      posVal += valuePbtc(st.qty, st.latestClose);
    }
  }
  for (const p of currStepPending) {
    if (p.side === 'buy') {
      posVal += p.amount;
    } else {
      const st = assets.get(p.asset);
      if (st !== undefined && st.latestClose > 0n) {
        const sellVal = valuePbtc(p.amount, st.latestClose);
        posVal = posVal > sellVal ? posVal - sellVal : 0n;
      }
    }
  }
  return Math.max(0, Number(posVal) / Number(eq));
}

function bullishBreadth(): number {
  let count = 0;
  for (const st of assets.values()) {
    if (st.closes.length >= 36) {
      const lastC = st.closes[st.closes.length - 1]!;
      if (lastC > st.emaLong * 1.003 && st.emaFast > st.emaSlow * 1.0005) {
        count += 1;
      }
    }
  }
  return count;
}

function decide(line: string): string {
  let parsed: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    parsed = JSON.parse(line);
  } catch {
    return HOLD_LINE;
  }
  if (parsed === null || typeof parsed !== 'object') return HOLD_LINE;
  const { asset, t, open, close } = parsed;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD_LINE;
  }

  const ts = t as number;
  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  if (openBig <= 0n || closeBig <= 0n) return HOLD_LINE;

  advanceStepIfNeeded(ts);
  settleAssetAtStepOpen(asset, openBig, ts);

  const st = getOrCreateAsset(asset);
  st.latestClose = closeBig;
  const closeF = Number(closeBig);
  st.closes.push(closeF);

  const alphaFast = 2 / (12 + 1);
  const alphaSlow = 2 / (36 + 1);
  const alphaLong = 2 / (72 + 1);
  if (st.closes.length === 1) {
    st.emaFast = closeF;
    st.emaSlow = closeF;
    st.emaLong = closeF;
  } else {
    st.emaFast = alphaFast * closeF + (1 - alphaFast) * st.emaFast;
    st.emaSlow = alphaSlow * closeF + (1 - alphaSlow) * st.emaSlow;
    st.emaLong = alphaLong * closeF + (1 - alphaLong) * st.emaLong;
  }
  st.emaSlowHistory.push(st.emaSlow);
  st.emaLongHistory.push(st.emaLong);

  if (st.justClosed) {
    st.justClosed = false;
  } else if (st.cooldown > 0) {
    st.cooldown -= 1;
  }

  const stepIndex = windowStartMs !== null ? Math.round((ts - windowStartMs) / STEP_MS) - 1 : 0;
  if (stepIndex >= MAX_STEP_INDEX) {
    return HOLD_LINE;
  }

  const eq = currentEquity();
  if (prevStepPending.length === 0 && eq > peakEquity) {
    peakEquity = eq;
  }
  const portfolioDD =
    peakEquity > 0n && eq < peakEquity
      ? Number(peakEquity - eq) / Number(peakEquity)
      : 0;

  const sigma = realizedVol(st.closes, 24);
  const er24 = efficiencyRatio(st.closes, 24);
  const er32 = efficiencyRatio(st.closes, 32);

  // Manage exits for held positions.
  if (st.qty > 0n) {
    st.holdBars += 1;
    if (closeF > st.peakClose) st.peakClose = closeF;

    const pnlFromEntry = st.entryPrice > 0 ? (closeF - st.entryPrice) / st.entryPrice : 0;
    const ddFromPeak = st.peakClose > 0 ? (st.peakClose - closeF) / st.peakClose : 0;
    const peakGain = st.entryPrice > 0 ? (st.peakClose - st.entryPrice) / st.entryPrice : 0;

    const isSafeguardExit = st.safeguardBuy;

    const hardStop = Math.max(0.018, Math.min(0.032, 4.5 * sigma));
    let trailStop: number;
    if (peakGain >= 0.035) {
      trailStop = Math.max(0.015, Math.min(0.025, 3.6 * sigma));
    } else if (peakGain >= 0.015) {
      trailStop = Math.max(0.018, Math.min(0.030, 4.4 * sigma));
    } else {
      trailStop = Math.max(0.022, Math.min(0.035, 5.0 * sigma));
    }

    const trendBroken =
      st.holdBars >= 10 &&
      st.emaFast < st.emaSlow * 0.997 &&
      closeF < st.emaSlow * 0.995;

    if (
      isSafeguardExit ||
      pnlFromEntry <= -hardStop ||
      ddFromPeak >= trailStop ||
      trendBroken
    ) {
      const q = (eq * QTY_PER_UNIT) / closeBig;
      if (q > 0n) {
        const sellQty = q >= st.qty ? st.qty : q;
        currStepPending.push({ asset, side: 'sell', amount: sellQty, t: ts });
        return '{"action":"sell","pct":100}\n';
      }
    }
    return HOLD_LINE;
  }

  // Zero-drift rule: do not open new buys while any later-ordered asset has an unsettled fill.
  if (prevStepPending.length > 0) {
    return HOLD_LINE;
  }

  // Late compliance safeguard: guarantee >= 1 filled trade before window ends.
  const anyPendingBuy = currStepPending.some((p) => p.side === 'buy');
  const anyHeld = Array.from(assets.values()).some((a) => a.qty > 0n);
  if (
    filledTrades === 0 &&
    !anyHeld &&
    !anyPendingBuy &&
    stepIndex >= 278 &&
    stepIndex <= 286
  ) {
    let lowestSigmaAsset = asset;
    let lowestSigma = sigma;
    for (const [name, a] of assets.entries()) {
      const s = realizedVol(a.closes, 24);
      if (s < lowestSigma) {
        lowestSigma = s;
        lowestSigmaAsset = name;
      }
    }
    if (asset === lowestSigmaAsset || stepIndex >= 284) {
      const maxPct = exactAvailableBuyPct(eq);
      if (maxPct >= 20) {
        const pct = 20;
        const spend = (eq * BigInt(pct)) / 100n;
        st.safeguardBuy = true;
        currStepPending.push({ asset, side: 'buy', amount: spend, t: ts });
        return `{"action":"buy","pct":${pct}}\n`;
      }
    }
  }

  // Portfolio drawdown governor: halt new speculative entries if drawdown >= 2.2%.
  if (portfolioDD >= 0.022) return HOLD_LINE;

  // Entry logic requires warmup and no active cooldown.
  const n = st.closes.length;
  if (n < 40 || st.cooldown > 0) return HOLD_LINE;

  const ret24 = closeF / st.closes[n - 25]! - 1;
  const ret36 = closeF / st.closes[n - 37]! - 1;
  const barRet = closeF / st.closes[n - 2]! - 1;
  // 8-bar EMA(36) slope: index (L-1) vs (L-9).
  const slowSlope =
    st.emaSlowHistory.length >= 9
      ? st.emaSlow / st.emaSlowHistory[st.emaSlowHistory.length - 9]! - 1
      : 0;
  // 24-bar EMA(72) slope: index (L-1) vs (L-25).
  const longSlope =
    st.emaLongHistory.length >= 25
      ? st.emaLong / st.emaLongHistory[st.emaLongHistory.length - 25]! - 1
      : 0;

  const hurdle24 = 0.013 + 1.8 * sigma;
  const hurdle36 = 0.016 + 2.2 * sigma;
  const macroTrendOk =
    st.emaSlow > st.emaLong &&
    closeF > st.emaLong * 1.004 &&
    longSlope >= 0;
  const shortTrendOk =
    st.emaFast > st.emaSlow * 1.0012 &&
    closeF > st.emaFast &&
    slowSlope > 0.0008;
  const momentumStrong = ret24 > hurdle24 && ret36 > hurdle36;
  const cleanTrend = er24 >= 0.34 && er32 >= 0.32;
  const notOverextended =
    barRet > -0.003 &&
    barRet < Math.max(0.014, 2.8 * sigma) &&
    closeF < st.emaSlow * 1.055;

  if (!macroTrendOk || !shortTrendOk || !momentumStrong || !cleanTrend || !notOverextended) {
    return HOLD_LINE;
  }

  const maxExposure = 0.70;
  const currExposure = totalOpenExposureRatio(eq);
  const availExposure = maxExposure - currExposure;
  if (availExposure < 0.20) return HOLD_LINE;

  const breadth = bullishBreadth();
  const baseTarget = Math.round(0.13 / Math.max(0.003, sigma));
  let capPct = breadth >= 2 ? 36 : 26;
  if (portfolioDD >= 0.012) {
    capPct = Math.min(capPct, 22);
  }
  let pct = Math.max(20, Math.min(capPct, baseTarget));
  pct = Math.min(pct, Math.floor(availExposure * 100));
  pct = Math.min(pct, exactAvailableBuyPct(eq));

  if (pct < 20) return HOLD_LINE;

  const spend = (eq * BigInt(pct)) / 100n;
  currStepPending.push({ asset, side: 'buy', amount: spend, t: ts });
  return `{"action":"buy","pct":${pct}}\n`;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

async function main(): Promise<void> {
  for await (const line of stdinLines()) {
    const out = decide(line);
    if (!process.stdout.write(out)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

void main();
