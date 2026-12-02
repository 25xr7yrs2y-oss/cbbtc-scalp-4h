import { runBars } from './vendor/makefun-bars.ts';
import type { Bar } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000;
const IMPACT_DEPTH_UNIT = 1_000_000;
const CADENCE_LIMIT = 9;
const HISTORY_LENGTH = 121;

const toLogBps = (price: string) => BPS * Math.log(Number(price));

type Minute = { close: number; high: number; low: number; move: number };
const history: Minute[] = [];
let anchor = 0;
let typicalRange = 0;
let peakEquity = 0;
let defensive = false;
let protective = false;
let coreNeedsRebalance = true;
let sleeveHeld = false;
let minutesSinceFill = CADENCE_LIMIT;

function observe(bar: Bar) {
  const close = toLogBps(bar.c);
  const high = toLogBps(bar.h);
  const low = toLogBps(bar.l);
  const previous = history.at(-1)?.close ?? close;
  const move = close - previous;
  const range = Math.max(high - low, Math.abs(move));
  if (history.length === 0) {
    anchor = close;
    typicalRange = range;
  }
  anchor += (close - anchor) / 96;
  typicalRange += (range - typicalRange) / 32;
  history.push({ close, high, low, move });
  if (history.length > HISTORY_LENGTH) history.shift();
}

function change(bars: number) {
  return history.at(-1)!.close - history[Math.max(0, history.length - 1 - bars)].close;
}

await runBars({
  onBatch(state, batch) {
    minutesSinceFill++;
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      minutesSinceFill = 0;
      if (fill.client_id.startsWith('raise-')) sleeveHeld = true;
      if (fill.client_id.startsWith('trim-')) sleeveHeld = false;
      if (fill.client_id.startsWith('core-')) coreNeedsRebalance = false;
    }

    const bar = batch.bars.find(({ symbol }) => symbol === SYMBOL);
    if (!bar) return [];
    observe(bar);
    if (state.warmingUp) return [];

    const { close, high, low } = history.at(-1)!;
    const range = Math.max(3, typicalRange);
    const equity = Number(state.equity);
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = 1 - equity / peakEquity;
    const displacement = close - anchor;
    const slowTravel = history.reduce((sum, minute) => sum + Math.abs(minute.move), 0);
    const slowMove = change(120);
    const downswing = slowMove < -Math.max(100, 12 * range)
      && displacement < -8 * range && slowMove < -0.40 * slowTravel;
    const recovery = displacement > 0 && change(36) > 3 * range;
    protective = protective ? drawdown > 0.032 : drawdown >= 0.044;
    const nextDefensive = protective || (defensive ? !recovery : downswing);
    if (nextDefensive !== defensive) {
      defensive = nextDefensive;
      coreNeedsRebalance = true;
    }

    const { fee_bps: fee, slippage_bps: slip, min_notional_quote_units: rawMinimum } = state.hello.fees;
    const minimum = BigInt(rawMinimum);
    const sleeve = minimum * 102n / 100n;
    const unit = 10 ** state.hello.capital.quote_scale;
    const depthInverse = bar.c_depth.reduce((sum, depth) => sum + IMPACT_DEPTH_UNIT / Number(depth), 0);
    const impact = (quote: bigint) => BPS * depthInverse * Number(quote) / unit;
    const sleeveCost = 2 * (fee + slip + impact(sleeve));
    const position = state.positions.get(SYMBOL);
    const positionValue = state.value(SYMBOL, position?.qty ?? 0n);
    const coreWeight = defensive ? 0.30 : 0.79;
    const coreTarget = BigInt(Math.floor(coreWeight * equity)) + (sleeveHeld ? sleeve : 0n);

    let changeInQuote: bigint;
    let purpose: string;
    if (coreNeedsRebalance && (coreTarget >= positionValue + minimum || coreTarget <= positionValue - minimum)) {
      changeInQuote = coreTarget - positionValue;
      purpose = 'core';
    } else {
      coreNeedsRebalance = false;
      const recent = history.slice(-12);
      const travel = recent.reduce((sum, minute) => sum + Math.abs(minute.move), 0);
      const efficiency = change(12) / Math.max(sleeveCost, travel);
      const bandHigh = Math.max(...recent.map(minute => minute.high));
      const bandLow = Math.min(...recent.map(minute => minute.low));
      const location = (close - bandLow) / Math.max(range, bandHigh - bandLow);
      const closeLocation = (close - low) / Math.max(1, high - low);
      const fast = change(3);
      const followThrough = efficiency > 0.33 && location > 0.70 && fast > range;
      const rebound = location < 0.40 && closeLocation > 0.70 && fast < -sleeveCost * 0.50;
      const deteriorating = efficiency < -0.33 && location < 0.35;
      const rejection = location > 0.65 && closeLocation < 0.35 && fast > sleeveCost * 0.50;

      const favorable = sleeveHeld ? deteriorating || rejection : followThrough || rebound;
      if (minutesSinceFill < CADENCE_LIMIT && !(minutesSinceFill >= 6 && favorable)) return [];
      changeInQuote = sleeveHeld ? -sleeve : sleeve;
      purpose = sleeveHeld ? 'trim' : 'raise';
    }

    // Sequence numbers identify retries and never inform the trading signal.
    const client_id = `${purpose}-${batch.seq}`;
    if (changeInQuote > 0n) {
      const spend = [changeInQuote, state.cash, state.weightRoom(SYMBOL)]
        .reduce((lowest, limit) => limit < lowest ? limit : lowest);
      if (spend < minimum) return [];
      const tolerance = Math.ceil(slip + impact(spend) + Math.max(25, 4 * range));
      return [{ side: 'buy', symbol: SYMBOL, client_id, notional_quote_units: spend,
        max_slippage_bps: Math.min(150, tolerance) }];
    }

    if (!position || positionValue === 0n) return [];
    const trim = -changeInQuote;
    const qty = trim >= positionValue ? position.qty : position.qty * trim / positionValue;
    if (qty !== position.qty && state.value(SYMBOL, qty) < minimum) return [];
    const tolerance = Math.ceil(slip + impact(trim) + Math.max(38, 5 * range));
    return [{ side: 'sell', symbol: SYMBOL, client_id, qty,
      max_slippage_bps: purpose === 'core' && defensive ? 300 : Math.min(180, tolerance) }];
  },
});
