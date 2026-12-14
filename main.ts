// Pump.fun 6H Paper Sprint (Dec 14) — confirmed-breakout graduation-edge bot.
//
// Idea, from the paid-zone anatomy of this template: most coins bleed fees, so
// capital concentrates only where a curve is already near graduation (real SOL
// reserve in the upper band) AND fresh demand is still arriving (net inflow,
// many distinct buyers, sells a minority, reserve at its peak = breakout, not
// a dip). The creator must not have sold. Entries are paced and capped; exits
// are mechanical (take-profit, trailing giveback, stop, flow reversal, creator
// sell, time). A small filler leg on liquid inflow coins satisfies the
// >=20 round-trip guardrail at minimum cost. Deterministic: no clock, no
// randomness, decisions only from batch events and account state.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- main leg parameters ----
const BAND_LO = 78; // real reserve (SOL) lower edge of the graduation band
const BAND_HI = 84.2; // upper edge; completion is ~85
const INFLOW_WIN = 150; // slots for the demand window
const INFLOW_MIN = 1.5; // net SOL inflow inside the window
const BUYS_MIN = 7; // buy trades inside the window
const BUYERS_MIN = 5; // distinct buyers inside the window
const SELL_RATIO_MAX = 0.55; // sell SOL / buy SOL inside the window
const PEAK_FRAC = 0.965; // reserve must be at least this fraction of its peak
const AGE_MIN = 40; // slots since create
const STAKE = 0.4; // SOL per main buy (order cap is 1% of reserve)
const MAX_MAIN_COST = 0.8; // SOL total cost per main coin (allows one add)
const MAX_MAIN_OPEN = 2;
const MAIN_COOLDOWN = 700; // slots between fresh main entries
const TP = 0.20; // take profit +20%
const TRAIL_ARM = 0.08; // trailing arms at +8%
const TRAIL_GIVEBACK = 0.07; // exit after 7% giveback from peak price
const STOP = -0.14; // hard stop -14%
const TIME_STOP = 4500; // slots
const REENTRY_BLACKOUT = 6000; // slots before a traded coin can be re-entered

// ---- filler leg parameters (guardrail: >=20 round trips of >=0.01 SOL) ----
const FILLER_STAKE = 0.013;
const FILLER_TARGET = 30; // round trips to aim for (buffer over 20)
const FILLER_RESERVE_MIN = 6;
const FILLER_HOLD = 35; // slots
const FILLER_TP = 0.035;
const FILLER_STOP = -0.035;
const MAX_FILLER_OPEN = 3;

interface TradeRec { slot: number; sol: number; buy: boolean; user: string }
interface Coin {
  created: number;
  creator: string;
  creatorSold: boolean;
  peakReserve: number;
  trades: TradeRec[];
  lastTradeSlot: number;
}
interface Held {
  kind: 'main' | 'filler';
  entrySlot: number;
  peakPrice: number;
  adds: number;
  seenPosition: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const blackoutUntil = new Map<string, number>();
const pendingSell = new Set<string>();
let roundTrips = 0;
let lastMainEntrySlot = -1_000_000;
let firstSlot = -1;

function priceOf(state: { curves: Map<string, { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }> }, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- ingest events into per-coin demand trackers ---
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            created: e.slot, creator: e.creator, creatorSold: false,
            peakReserve: 0, trades: [], lastTradeSlot: e.slot,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (!coin) {
          coin = { created: e.slot, creator: e.creator, creatorSold: false, peakReserve: 0, trades: [], lastTradeSlot: e.slot };
          coins.set(e.mint, coin);
        }
        const reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
        if (reserve > coin.peakReserve) coin.peakReserve = reserve;
        coin.lastTradeSlot = e.slot;
        if (!e.is_buy && e.user === coin.creator) coin.creatorSold = true;
        // Only track demand for coins that could matter (near band or held);
        // keeps memory bounded on a long window.
        if (reserve >= 8 || held.has(e.mint)) {
          coin.trades.push({ slot: e.slot, sol: Number(BigInt(e.quote_amount)) / SOL, buy: e.is_buy, user: e.user });
          if (coin.trades.length > 400) coin.trades.splice(0, coin.trades.length - 400);
        }
      }
    }

    // --- account for fills: round trips, held bookkeeping ---
    for (const f of batch.fills) {
      if (f.status !== 'filled') { pendingSell.delete(f.mint); continue; }
      if (f.side === 'sell') {
        pendingSell.delete(f.mint);
        const h = held.get(f.mint);
        if (h) {
          held.delete(f.mint);
          roundTrips += 1;
          blackoutUntil.set(f.mint, slot + REENTRY_BLACKOUT);
        }
      }
    }
    // Drop held records the account no longer shows (completion/flatten
    // closes) — but only after a grace window, since a fresh buy is pending
    // for latency_slots before it appears as a position.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        const h = held.get(mint)!;
        if (slot - h.entrySlot < 20) continue;
        held.delete(mint);
        if (h.seenPosition) {
          roundTrips += 1;
          blackoutUntil.set(mint, slot + REENTRY_BLACKOUT);
        } else {
          blackoutUntil.set(mint, slot + 300); // buy never landed; brief pause
        }
      } else {
        held.get(mint)!.seenPosition = true;
      }
    }

    const windowStats = (coin: Coin, win: number) => {
      let buySol = 0, sellSol = 0, buys = 0;
      const buyers = new Set<string>();
      for (let i = coin.trades.length - 1; i >= 0; i--) {
        const t = coin.trades[i];
        if (t.slot < slot - win) break;
        if (t.buy) { buySol += t.sol; buys += 1; buyers.add(t.user); }
        else sellSol += t.sol;
      }
      return { net: buySol - sellSol, buySol, sellSol, buys, buyers: buyers.size };
    };

    // --- exits first ---
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete || pendingSell.has(mint)) continue;
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      if (price > h.peakPrice) h.peakPrice = price;
      const cost = Number(pos.cost_lamports) / SOL;
      const tokens = Number(pos.token_amount);
      // Mark value in SOL: tokens * price(lamports per token unit) / SOL.
      const value = (tokens * price) / SOL;
      const pnlFrac = cost > 0 ? value / cost - 1 : 0;
      const coin = coins.get(mint);
      let exit = false;
      if (h.kind === 'filler') {
        exit = pnlFrac >= FILLER_TP || pnlFrac <= FILLER_STOP || slot - h.entrySlot >= FILLER_HOLD;
      } else {
        const giveback = h.peakPrice > 0 ? 1 - price / h.peakPrice : 0;
        const armed = cost > 0 && (tokens * h.peakPrice) / SOL / cost - 1 >= TRAIL_ARM;
        exit =
          pnlFrac >= TP ||
          pnlFrac <= STOP ||
          (armed && giveback >= TRAIL_GIVEBACK) ||
          slot - h.entrySlot >= TIME_STOP ||
          (coin !== undefined && coin.creatorSold && pnlFrac < 0.05);
        if (!exit && coin && pnlFrac < 0) {
          const s = windowStats(coin, 60);
          if (s.net < -1.6) exit = true; // demand reversed hard while underwater
        }
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1000 });
        pendingSell.add(mint);
      }
    }

    // --- entries ---
    const openCount = state.committedPositionCount();
    const maxOpen = state.hello.caps.max_open_positions;
    let mainOpen = 0, fillerOpen = 0;
    for (const h of held.values()) (h.kind === 'main' ? mainOpen++ : fillerOpen++);

    // Candidate scan over coins touched recently (bounded work per batch).
    const touched = new Set<string>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);

    // Main leg: fresh entries and one pyramid add.
    if (orders.length < maxOrders && slot - lastMainEntrySlot >= MAIN_COOLDOWN) {
      let best: { mint: string; score: number; add: boolean } | null = null;
      for (const mint of touched) {
        const coin = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!coin || !curve || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < BAND_LO || reserve > BAND_HI) continue;
        if (coin.creatorSold) continue;
        if (slot - coin.created < AGE_MIN) continue;
        if (reserve < PEAK_FRAC * coin.peakReserve) continue;
        const s = windowStats(coin, INFLOW_WIN);
        if (s.net < INFLOW_MIN || s.buys < BUYS_MIN || s.buyers < BUYERS_MIN) continue;
        if (s.buySol > 0 && s.sellSol / s.buySol > SELL_RATIO_MAX) continue;
        const h = held.get(mint);
        const isAdd = h !== undefined && h.kind === 'main' && h.adds < 1;
        if (h && !isAdd) continue;
        if (!h) {
          if (mainOpen >= MAX_MAIN_OPEN || openCount + orders.length >= maxOpen) continue;
          if ((blackoutUntil.get(mint) ?? 0) > slot) continue;
          const pos = state.positions.get(mint);
          if (pos) continue;
        } else {
          const pos = state.positions.get(mint);
          if (!pos || Number(pos.cost_lamports) / SOL >= MAX_MAIN_COST) continue;
          if (pendingSell.has(mint)) continue;
        }
        const score = s.net + s.buyers * 0.15 + reserve * 0.01;
        if (!best || score > best.score) best = { mint, score, add: isAdd };
      }
      if (best) {
        const cap = state.maxBuyLamports(best.mint);
        const want = BigInt(Math.round(STAKE * SOL));
        const amount = cap < want ? cap : want;
        if (amount >= BigInt(Math.round(0.05 * SOL)) && free >= amount + tx) {
          orders.push({ side: 'buy', mint: best.mint, quote_lamports: amount, max_slippage_bps: 500 });
          free -= amount + tx;
          if (best.add) {
            held.get(best.mint)!.adds += 1;
          } else {
            held.set(best.mint, { kind: 'main', entrySlot: slot, peakPrice: priceOf(state, best.mint), adds: 0, seenPosition: false });
            lastMainEntrySlot = slot;
          }
        }
      }
    }

    // Filler leg: cheap round trips on liquid coins with live inflow, only
    // while the guardrail count still needs them.
    const projected = roundTrips + held.size;
    if (
      orders.length < maxOrders &&
      projected < FILLER_TARGET &&
      fillerOpen < MAX_FILLER_OPEN &&
      openCount + orders.length < maxOpen
    ) {
      let fillerAdded = 0;
      for (const mint of touched) {
        if (orders.length >= maxOrders) break;
        if (held.has(mint) || state.positions.has(mint)) continue;
        if ((blackoutUntil.get(mint) ?? 0) > slot) continue;
        const coin = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!coin || !curve || curve.complete || coin.creatorSold) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < FILLER_RESERVE_MIN || reserve > BAND_HI) continue;
        if (reserve < 0.92 * coin.peakReserve) continue;
        const s = windowStats(coin, 90);
        if (s.net < 0.05 || s.buys < 2) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(FILLER_STAKE * SOL));
        if (cap < want || free < want + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: want, max_slippage_bps: 500 });
        free -= want + tx;
        held.set(mint, { kind: 'filler', entrySlot: slot, peakPrice: priceOf(state, mint), adds: 0, seenPosition: false });
        if (++fillerAdded >= 2) break;
      }
    }

    return orders;
  },
});
