// Steady Northstar — live paper-trading bot for predicted-crypto-week-02.
//
// Strategy: a volatility-scaled EMA trend basket over BTC/ETH/SOL perpetuals
// on predicted.gg. Each asset gets a signed target notional from its hourly
// EMA10/EMA40 spread plus a slice of 24h momentum, capped at 6.5% of equity
// per asset (gross exposure stays near or below ~20%, far from liquidation).
// The race is scored by MPPM(gamma=10), which punishes variance hard, so the
// bot trades small, rebalances toward target every cycle, halves size in a
// drawdown, goes flat on a deep drawdown, and flattens before the deadline
// to lock the final split. Prices come from Kraken's public hourly candles;
// predicted.gg itself sends no market data.
//
// Every race order is tagged client_order_id = mf1.<commit8>.<n> where
// commit8 is the submitted commit and n is a persisted counter. The counter
// is saved before an order is sent, and network retries reuse the same id
// and payload, so a retry can never double-trade (the venue treats the id
// as an idempotency key).
//
// Env: CT_API_KEY (required unless DRY_RUN), COMMIT8 (required to trade),
// PREDICTED_API_URL (default https://api.predicted.gg), BOT_STATE (state
// file path), CYCLE_SECONDS (default 900), DRY_RUN=1, ONCE=1.
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";

const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.COMMIT8 || "").toLowerCase();
const DRY = process.env.DRY_RUN === "1";
const ONCE = process.env.ONCE === "1";
const CYCLE_MS = Math.max(60, Number(process.env.CYCLE_SECONDS || 900)) * 1000;
const STATE_PATH = process.env.BOT_STATE || new URL("./state.json", import.meta.url).pathname;
const FLATTEN_AT = Date.parse("2027-01-04T20:00:00Z");
const RACE_END = Date.parse("2027-01-04T21:54:00Z");
const ORDER_GAP_MS = 22_000; // venue allows ~3 orders/minute sustained

const ASSETS = [
  { symbol: "BTC-PERP.HYPERLIQUID", kraken: "XBTUSD", minQty: 0.00001, qtyStep: 0.00001 },
  { symbol: "ETH-PERP.HYPERLIQUID", kraken: "ETHUSD", minQty: 0.0001, qtyStep: 0.0001 },
  { symbol: "SOL-PERP.HYPERLIQUID", kraken: "SOLUSD", minQty: 0.01, qtyStep: 0.01 },
];
const MAX_ASSET_FRAC = 0.065; // per-asset target cap, fraction of equity
const FULL_SCORE = 0.008; // trend score that earns the full cap
const DEADBAND = 0.0012; // scores inside this are treated as no trend

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
function log(event, fields = {}) {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
}

function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, "utf8")); } catch { /* fall through */ }
  }
  return { counter: 0, cycles: 0, ordersPlaced: 0, peakEquity: 0, startedAt: new Date().toISOString() };
}
function saveState(state) {
  const tmp = STATE_PATH + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_PATH);
}

async function httpJson(url, options = {}, tries = 4) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* keep null */ }
      if (res.status === 429 || res.status === 503) {
        const wait = clamp(Number(res.headers.get("retry-after") || 30), 5, 180);
        log("rate_limited", { url, status: res.status, waitSeconds: wait });
        await sleep(wait * 1000);
        continue;
      }
      return { status: res.status, body, text };
    } catch (err) {
      lastErr = err;
      await sleep(2000 * (attempt + 1));
    }
  }
  throw lastErr || new Error("request failed: " + url);
}

const authHeaders = () => ({ Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" });

async function venueGet(path) {
  const { status, body, text } = await httpJson(API + path, { headers: authHeaders() });
  if (status !== 200) throw new Error(`GET ${path} -> ${status} ${text.slice(0, 200)}`);
  return body;
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function hourlyVol(closes, lookback = 72) {
  const rets = [];
  for (let i = Math.max(1, closes.length - lookback); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

// Trend read for one asset from Kraken hourly closes.
async function readTrend(asset) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${asset.kraken}&interval=60`;
  const { status, body } = await httpJson(url, { headers: { "User-Agent": "steady-northstar/1.0" } });
  if (status !== 200 || !body || (body.error && body.error.length)) {
    throw new Error(`kraken ${asset.kraken} -> ${status} ${JSON.stringify(body?.error)}`);
  }
  const seriesKey = Object.keys(body.result).find((k) => k !== "last");
  const closes = body.result[seriesKey].map((c) => Number(c[4]));
  if (closes.length < 60) throw new Error(`kraken ${asset.kraken}: only ${closes.length} candles`);
  const price = closes[closes.length - 1];
  const spread = ema(closes, 10) / ema(closes, 40) - 1;
  const momentum24 = price / closes[closes.length - 25] - 1;
  let score = spread + 0.25 * momentum24;
  if (Math.abs(score) < DEADBAND) score = 0;
  const vol = hourlyVol(closes);
  const volScale = clamp(0.0042 / Math.max(vol, 0.0005), 0.55, 1.1);
  return { price, spread, momentum24, score, vol, volScale };
}

// Signed current notional per symbol from the venue's position list.
// qty is signed (negative = short); market_value is the fallback.
function currentNotionals(positions, prices) {
  const out = new Map();
  for (const p of positions.items || []) {
    const qty = Number(p.qty);
    const px = prices.get(p.symbol);
    if (Number.isFinite(qty) && px) out.set(p.symbol, qty * px);
    else if (p.market_value !== undefined) out.set(p.symbol, Number(p.market_value));
  }
  return out;
}

function roundQty(qty, step) {
  const floored = Math.floor(qty / step) * step;
  return Number(floored.toFixed(8));
}

async function placeOrder(state, asset, side, qty) {
  if (DRY) {
    // Preview only: never burn a counter value or touch the state file.
    log("dry_order", { client_order_id: `mf1.${COMMIT8 || "<commit8>"}.${state.counter + 1}`, symbol: asset.symbol, side, qty: String(qty) });
    return { dry: true };
  }
  state.counter += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  saveState(state); // persist the counter before sending: retries stay idempotent
  const payload = {
    client_order_id: clientOrderId,
    symbol: asset.symbol,
    asset_class: "crypto",
    side,
    qty: String(qty),
    type: "market",
    time_in_force: "gtc",
  };
  const { status, body, text } = await httpJson(API + "/v1/orders", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  if (status >= 200 && status < 300 && body?.order) {
    state.ordersPlaced += 1;
    saveState(state);
    const o = body.order;
    log("order", {
      clientOrderId, symbol: asset.symbol, side, qty,
      status: o.status, filledQty: o.filled_qty, avgFillPrice: o.avg_fill_price,
      fees: o.fees, reason: o.reason ?? null,
    });
    return o;
  }
  log("order_rejected", { clientOrderId, symbol: asset.symbol, side, qty, httpStatus: status, body: text.slice(0, 300) });
  return null;
}

function drawdownScale(equity, peak) {
  if (equity < 96_000) return 0; // deep drawdown: target flat, protect the floor
  const dd = peak > 0 ? 1 - equity / peak : 0;
  if (dd > 0.025) return 0.45;
  if (dd > 0.012) return 0.7;
  return 1;
}

function rebalanceThreshold(state, now) {
  // The race needs >= 10 fills; if activity is still low late in the
  // window, rebalance on smaller drifts so fills accumulate in time.
  if (state.ordersPlaced < 14 && now > Date.parse("2027-01-03T00:00:00Z")) return 80;
  if (state.ordersPlaced < 14 && now > Date.parse("2027-01-01T00:00:00Z")) return 140;
  return 300;
}

async function runCycle(state) {
  const now = Date.now();
  const flattening = now >= FLATTEN_AT;
  const account = await venueGet("/v1/account");
  const equity = Number(account.equity);
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const ddScale = flattening ? 0 : drawdownScale(equity, state.peakEquity);

  const trends = new Map();
  const prices = new Map();
  for (const asset of ASSETS) {
    const trend = await readTrend(asset);
    trends.set(asset.symbol, trend);
    prices.set(asset.symbol, trend.price);
  }
  const positions = await venueGet("/v1/positions");
  const current = currentNotionals(positions, prices);
  // Ramp in over the first two cycles instead of jumping to full size.
  const ramp = state.cycles === 0 ? 0.55 : state.cycles === 1 ? 0.8 : 1;
  const threshold = flattening ? 50 : rebalanceThreshold(state, now);

  log("cycle", {
    equity, cash: account.cash, feesTotal: account.fees_total,
    fundingTotal: account.funding_total, peakEquity: state.peakEquity,
    ddScale, ramp, threshold, flattening, ordersPlaced: state.ordersPlaced,
    positions: (positions.items || []).map((p) => ({ symbol: p.symbol, qty: p.qty, marketValue: p.market_value ?? null })),
  });

  let sent = 0;
  for (const asset of ASSETS) {
    const trend = trends.get(asset.symbol);
    const targetFrac = clamp(trend.score / FULL_SCORE, -1, 1) * MAX_ASSET_FRAC * trend.volScale * ddScale;
    const target = equity * targetFrac;
    const have = current.get(asset.symbol) || 0;
    let diff = (target - have) * (flattening ? 1 : ramp);
    log("asset", {
      symbol: asset.symbol, price: trend.price,
      spreadPct: +(trend.spread * 100).toFixed(3),
      momentum24Pct: +(trend.momentum24 * 100).toFixed(2),
      scorePct: +(trend.score * 100).toFixed(3),
      volScale: +trend.volScale.toFixed(2),
      targetUsd: Math.round(target), currentUsd: Math.round(have), diffUsd: Math.round(diff),
    });
    if (Math.abs(diff) < threshold) continue;
    // One order may open/add at most 25% of equity; our caps keep us far
    // below that, but clamp anyway so a data glitch cannot oversize.
    diff = clamp(diff, -0.2 * equity, 0.2 * equity);
    const qty = roundQty(Math.abs(diff) / trend.price, asset.qtyStep);
    if (qty < asset.minQty) continue;
    if (sent > 0) await sleep(ORDER_GAP_MS);
    await placeOrder(state, asset, diff > 0 ? "buy" : "sell", qty);
    sent += 1;
  }
  state.cycles += 1;
  saveState(state);
  return { equity, sent, flattening };
}

async function main() {
  if (!DRY && !KEY) throw new Error("CT_API_KEY is required (or set DRY_RUN=1)");
  if (!DRY && !/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error("COMMIT8 must be the first 8 hex chars of the submitted commit");
  const state = loadState();
  log("start", { dry: DRY, once: ONCE, commit8: COMMIT8 || null, cycleSeconds: CYCLE_MS / 1000, counter: state.counter });
  for (;;) {
    try {
      const { flattening } = await runCycle(state);
      if (flattening && Date.now() > RACE_END) { log("race_over"); break; }
    } catch (err) {
      log("cycle_error", { message: String(err?.message || err).slice(0, 300) });
    }
    if (ONCE) break;
    await sleep(CYCLE_MS);
  }
}

main().catch((err) => { log("fatal", { message: String(err?.message || err) }); process.exit(1); });
