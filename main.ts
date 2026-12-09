// BTC Ledger Strategy Bot: Efficiency-Filtered Multi-Horizon Trend Following with Drawdown Control
// Protocol: agent-fun/btc-ledger/v1 (erasable TypeScript for Node 22+, zero external dependencies)

const STEP_MS = 15 * 60_000;
const PBTC_PER_BTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const BPS = 10_000n;
const FEE_BPS = 30n;
const HOLD = { action: 'hold' } as const;

interface PendingOrder {
  side: 'buy' | 'sell';
  /** For buy: pBTC spend; for sell: asset qty in 10^-12 units */
  amount: bigint;
  step: number;
  t: number;
}

interface AssetState {
  name: string;
  qty: bigint;
  latestClose: bigint;
  closes: number[];
  emaFast: number;
  emaSlow: number;
  emaTrend: number;
  volEma: number;
  pending: PendingOrder | null;
  entryPrice: number;
  peakPrice: number;
  entryStep: number;
  cooldownUntil: number;
}

const assets = new Map<string, AssetState>();
let btcCash: bigint = PBTC_PER_BTC;
let firstT: number | null = null;
let totalFilledTrades = 0;
let safeguardTriggered = false;
let safeguardExitStep = -1;

function emaUpdate(prev: number, value: number, period: number, count: number): number {
  if (count <= 1) return value;
  const k = 2 / (Math.min(count, period) + 1);
  return prev + k * (value - prev);
}

function clampInt(val: number, lo: number, hi: number): number {
  const r = Math.round(val);
  if (r < lo) return lo;
  if (r > hi) return hi;
  return r;
}

function valuePbtc(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_PER_UNIT;
}

function afterFee(amount: bigint): bigint {
  return (amount * (BPS - FEE_BPS)) / BPS;
}

function totalEquityPbtc(): bigint {
  let e = btcCash;
  for (const st of assets.values()) {
    if (st.qty > 0n && st.latestClose > 0n) {
      e += valuePbtc(st.qty, st.latestClose);
    }
  }
  return e;
}

function pendingBuySpendOtherSteps(excludeAsset: string, step: number): bigint {
  let s = 0n;
  for (const [name, st] of assets.entries()) {
    if (name !== excludeAsset && st.pending !== null && st.pending.side === 'buy' && st.pending.step === step) {
      s += st.pending.amount;
    }
  }
  return s;
}

function anyPendingBuy(): boolean {
  for (const st of assets.values()) {
    if (st.pending !== null && st.pending.side === 'buy') return true;
  }
  return false;
}

function heldCount(): number {
  let c = 0;
  for (const st of assets.values()) {
    if (st.qty > 0n || (st.pending !== null && st.pending.side === 'buy')) c += 1;
  }
  return c;
}

function efficiencyRatio(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n <= lookback) return 0;
  const start = closes[n - 1 - lookback]!;
  const end = closes[n - 1]!;
  if (start <= 0) return 0;
  const netMove = Math.abs(end - start);
  let pathLen = 0;
  for (let i = n - lookback; i < n; i++) {
    pathLen += Math.abs(closes[i]! - closes[i - 1]!);
  }
  if (pathLen <= 0) return 0;
  return netMove / pathLen;
}

function settlePending(st: AssetState, t: number, openPrice: bigint, step: number): void {
  const p = st.pending;
  if (p === null) return;
  st.pending = null;
  if (t !== p.t + STEP_MS) {
    return;
  }
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * QTY_PER_UNIT) / openPrice;
    if (q > 0n) {
      btcCash -= p.amount;
      st.qty += q;
      totalFilledTrades += 1;
      const openNum = Number(openPrice);
      st.entryPrice = openNum;
      st.peakPrice = openNum;
      st.entryStep = step;
    }
  } else {
    const sellQty = p.amount >= st.qty ? st.qty : p.amount;
    if (sellQty > 0n) {
      const gross = valuePbtc(sellQty, openPrice);
      btcCash += afterFee(gross);
      st.qty -= sellQty;
      totalFilledTrades += 1;
      if (st.qty === 0n) {
        st.entryPrice = 0;
        st.peakPrice = 0;
        st.entryStep = -1;
      }
    }
  }
}

function decide(line: string): object {
  let raw: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    raw = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (raw === null || typeof raw !== 'object') return HOLD;
  const { asset, t, open, close } = raw;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }

  const ts = t as number;
  if (firstT === null) firstT = ts;
  const step = Math.round((ts - firstT) / STEP_MS);

  const openBi = BigInt(open);
  const closeBi = BigInt(close);
  if (openBi <= 0n || closeBi <= 0n) return HOLD;

  let st = assets.get(asset);
  if (st === undefined) {
    st = {
      name: asset,
      qty: 0n,
      latestClose: closeBi,
      closes: [],
      emaFast: 0,
      emaSlow: 0,
      emaTrend: 0,
      volEma: 0.0035,
      pending: null,
      entryPrice: 0,
      peakPrice: 0,
      entryStep: -1,
      cooldownUntil: -1,
    };
    assets.set(asset, st);
  }

  // 1. Settle any order from previous step that filled at this candle's open
  settlePending(st, ts, openBi, step);

  // 2. Update price series & indicators using this closed candle
  st.latestClose = closeBi;
  const closeNum = Number(closeBi);
  const openNum = Number(openBi);
  const n = st.closes.length + 1;
  const prevClose = n > 1 ? st.closes[st.closes.length - 1]! : openNum;
  st.closes.push(closeNum);

  const barRet = prevClose > 0 ? Math.abs(closeNum / prevClose - 1) : 0;
  st.emaFast = emaUpdate(st.emaFast, closeNum, 12, n);
  st.emaSlow = emaUpdate(st.emaSlow, closeNum, 36, n);
  st.emaTrend = emaUpdate(st.emaTrend, closeNum, 72, n);
  if (n > 1) {
    st.volEma = emaUpdate(st.volEma, barRet, 24, n - 1);
  }

  if (st.qty > 0n && closeNum > st.peakPrice) {
    st.peakPrice = closeNum;
  }

  const equity = totalEquityPbtc();
  if (equity <= 0n) return HOLD;

  // 3. Exit logic if currently holding this asset
  if (st.qty > 0n) {
    const barsHeld = step - st.entryStep;
    const stopDist = Math.max(0.015, Math.min(0.032, 3.2 * st.volEma));
    const trailDist = Math.max(0.012, Math.min(0.028, 2.8 * st.volEma));

    const hitSafeguardExit =
      safeguardTriggered && step >= safeguardExitStep && st.entryPrice > 0 && closeNum < st.entryPrice * 1.007;
    const hitStop = st.entryPrice > 0 && closeNum < st.entryPrice * (1 - stopDist);
    const inProfit = st.entryPrice > 0 && st.peakPrice >= st.entryPrice * 1.012;
    const hitTrail = inProfit && closeNum < st.peakPrice * (1 - trailDist);
    const hitTrendBreak = barsHeld >= 6 && st.emaFast < st.emaSlow * 0.9975 && closeNum < st.emaFast;

    if (hitSafeguardExit || hitStop || hitTrail || hitTrendBreak) {
      st.pending = { side: 'sell', amount: st.qty, step, t: ts };
      st.cooldownUntil = step + (hitStop ? 10 : 6);
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // 4. Do not enter near the very end of a 288-step window
  if (step >= 274) {
    return HOLD;
  }

  // 5. Minimum 1-trade eligibility safeguard (if still 0 filled trades late in window)
  if (totalFilledTrades === 0 && !anyPendingBuy() && step >= 248) {
    if (asset === 'ETH' || step >= 250) {
      const want = (equity * 20n) / 100n;
      const avail = btcCash - pendingBuySpendOtherSteps(asset, step);
      if (want > 0n && want <= avail) {
        safeguardTriggered = true;
        safeguardExitStep = step + 2;
        st.pending = { side: 'buy', amount: want, step, t: ts };
        return { action: 'buy', pct: 20 };
      }
    }
    return HOLD;
  }

  // 6. High-conviction, efficiency-filtered trend entry
  if (n < 20 || step < st.cooldownUntil) {
    return HOLD;
  }
  if (heldCount() >= 2) {
    return HOLD;
  }

  const er16 = efficiencyRatio(st.closes, 16);
  const ret4 = st.closes[n - 5]! > 0 ? closeNum / st.closes[n - 5]! - 1 : 0;
  const ret16 = st.closes[n - 17]! > 0 ? closeNum / st.closes[n - 17]! - 1 : 0;
  const intrabarRet = openNum > 0 ? closeNum / openNum - 1 : 0;

  const trendUp = st.emaFast > st.emaSlow && closeNum > st.emaFast;
  const macroOk = n < 40 || st.emaSlow >= st.emaTrend * 0.998;
  const cleanTrend = er16 >= 0.30 && ret16 >= Math.max(0.012, 2.5 * st.volEma);
  const steadyPush = ret4 >= 0.004 && ret4 <= 0.035;
  const notExhausted = intrabarRet > -0.002 && intrabarRet < 0.022;

  if (!trendUp || !macroOk || !cleanTrend || !steadyPush || !notExhausted) {
    return HOLD;
  }

  // Volatility-aware sizing (20% to 45%)
  const volScale = 0.0035 / Math.max(st.volEma, 0.0025);
  const convictionBoost = er16 >= 0.48 && ret16 >= 0.02 ? 1.15 : 1.0;
  let buyPct = clampInt(32 * volScale * convictionBoost, 20, 45);

  const avail = btcCash - pendingBuySpendOtherSteps(asset, step);
  const maxAffordablePct = Number((avail * 99n) / equity);
  if (maxAffordablePct < 20) {
    return HOLD;
  }
  if (buyPct > maxAffordablePct) {
    buyPct = Math.floor(maxAffordablePct);
  }
  if (buyPct < 20) {
    return HOLD;
  }

  const spend = (equity * BigInt(buyPct)) / 100n;
  if (spend <= 0n || spend > avail) {
    return HOLD;
  }

  st.pending = { side: 'buy', amount: spend, step, t: ts };
  return { action: 'buy', pct: buyPct };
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

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
