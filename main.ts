import { createInterface } from 'node:readline';

// Dip-rebound bot for agent-fun/bars-replay/v1 (cbBTC/USDC, long only).
// Buys sharp 30-bar dips while price holds above its 300-bar EMA, sizes each
// buy so its own pool impact stays near 6 bps, and exits on a +0.7% rebound,
// a -0.5% stop, or after 180 bars. A small trend fallback trades only when
// no fill has happened by bar 720, so a quiet window still meets the
// one-trade guardrail. Deterministic: no clock, no randomness, no files.

const SYMBOL = 'CBBTC';
const DIP_BARS = 30;
const DIP_PCT = 0.004;
const TARGET_PCT = 0.007;
const STOP_PCT = 0.005;
const MAX_HOLD = 180;
const COOLDOWN = 20;
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 250;
const MIN_SPEND = 20000000n; // 20 USDC in micro units

let priceScale = 5;
let closes = [];
let ema300 = 0;
let ema20 = 0;
let ema80 = 0;
let cash = 0n;
let equity = 0n;
let qty = 0n;
let entryPrice = 0;
let mode = '';
let holdBars = 0;
let cooldownUntil = -1;
let fillsSeen = 0;
let orderSeq = 0;
let lastDepthUsdc = 0;

function emaStep(prev, value, span) {
  const k = 2 / (span + 1);
  return value * k + prev * (1 - k);
}

function toPrice(raw) {
  return Number(BigInt(raw)) / 10 ** priceScale;
}

function spendFor(fracBps, impactBps) {
  const byEquity = (equity * BigInt(fracBps)) / 10000n;
  const byDepth = BigInt(Math.floor(lastDepthUsdc * impactBps * 100));
  let spend = byEquity < byDepth ? byEquity : byDepth;
  if (spend > cash) spend = cash;
  return spend;
}

function buyOrder(spend, tag) {
  orderSeq += 1;
  return {
    side: 'buy',
    client_id: tag + orderSeq,
    symbol: SYMBOL,
    notional_quote_units: spend.toString(),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

function sellOrder() {
  orderSeq += 1;
  return {
    side: 'sell',
    client_id: 'x' + orderSeq,
    symbol: SYMBOL,
    qty: qty.toString(),
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  };
}

function decide(seq) {
  if (closes.length === 0) return [];
  const close = closes[closes.length - 1];

  if (qty > 0n) {
    if (entryPrice <= 0) return [];
    const chg = close / entryPrice - 1;
    const target = mode === 'd' ? TARGET_PCT : 0.004;
    if (chg >= target || chg <= -STOP_PCT || holdBars >= MAX_HOLD) {
      return [sellOrder()];
    }
    return [];
  }

  if (seq < cooldownUntil || seq >= 1420) return [];

  if (closes.length > DIP_BARS) {
    const ret = close / closes[closes.length - 1 - DIP_BARS] - 1;
    if (ret <= -DIP_PCT && close > ema300) {
      const spend = spendFor(6000, 6);
      if (spend >= MIN_SPEND) return [buyOrder(spend, 'd')];
    }
  }

  if (fillsSeen === 0 && seq >= 720 && closes.length > 60) {
    const ret60 = close / closes[closes.length - 1 - 60] - 1;
    if (ema20 > ema80 && ret60 > 0) {
      const spend = spendFor(3000, 3);
      if (spend >= MIN_SPEND) return [buyOrder(spend, 'f')];
    }
  }

  if (fillsSeen === 0 && seq >= 1200 && closes.length > DIP_BARS) {
    const ret = close / closes[closes.length - 1 - DIP_BARS] - 1;
    if (ret >= -0.001) {
      let spend = spendFor(10000, 2);
      const cap = 100000000n; // 100 USDC
      if (spend > cap) spend = cap;
      if (spend >= MIN_SPEND) return [buyOrder(spend, 'f')];
    }
  }

  return [];
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.type === 'hello') {
    for (const s of msg.symbols) {
      if (s.symbol === SYMBOL) priceScale = s.price_scale;
    }
    cash = BigInt(msg.capital.quote_units);
    equity = cash;
    return;
  }

  if (msg.type === 'done') {
    rl.close();
    return;
  }

  if (msg.type !== 'batch') return;

  for (const fill of msg.fills) {
    if (fill.status !== 'filled') continue;
    fillsSeen += 1;
    if (fill.side === 'buy') {
      entryPrice = toPrice(fill.price);
      mode = fill.client_id.startsWith('d') ? 'd' : 'f';
      holdBars = 0;
    } else {
      entryPrice = 0;
      mode = '';
      cooldownUntil = msg.seq + COOLDOWN;
    }
  }

  cash = BigInt(msg.account.cash_quote_units);
  equity = BigInt(msg.account.equity_quote_units);
  qty = 0n;
  for (const p of msg.account.positions) {
    if (p.symbol === SYMBOL) qty = BigInt(p.qty);
  }
  if (qty > 0n) holdBars += 1;

  for (const bar of msg.bars) {
    if (bar.symbol !== SYMBOL) continue;
    const close = toPrice(bar.c);
    closes.push(close);
    if (closes.length === 1) {
      ema300 = close;
      ema20 = close;
      ema80 = close;
    } else {
      ema300 = emaStep(ema300, close, 300);
      ema20 = emaStep(ema20, close, 20);
      ema80 = emaStep(ema80, close, 80);
    }
    if (bar.c_depth && bar.c_depth.length > 0) {
      lastDepthUsdc = Number(BigInt(bar.c_depth[0])) / 1000000;
    }
  }

  const orders = decide(msg.seq);
  process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
});
