// make.fun — Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins
// https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3
//
// Small-stake launch-momentum bot for the pump.fun bonding-curve replay.
//
// Idea: most fresh curves die, a few run hard in their first minutes. The bot
// only buys launches whose opening tape already shows broad, net-positive
// demand (several distinct buyers, buys dominating sells, creator has not
// sold, price up but not yet parabolic), sizes each bet small (a fraction of
// a SOL, further capped by the harness 1%-of-reserve order cap), keeps at
// most four positions open, cuts losers quickly, and lets winners run behind
// a trailing stop. Many small independent bets keep drawdown shallow while
// the right tail (a curve that keeps climbing) carries the PnL.
//
// Deterministic: no clock, no randomness, only the batch stream.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry window / tape requirements.
const MIN_AGE = 1; // slots after create before buying
const MAX_AGE = 15; // after this the launch tape is stale
const MIN_TRADES = 5;
const MIN_BUYERS = 5;
const MAX_SELL_RATIO = 0.35; // sold SOL / bought SOL on the tape so far
const MIN_NET_SOL = 2.0; // net inflow on the tape
const MIN_REAL_SOL = 3; // curve must already hold some real SOL
const MAX_REAL_SOL = 80;
const MIN_RUNUP = 1.03; // price vs create price
const MAX_RUNUP = 2.0;

// Sizing / portfolio.
const STAKE_SOL = 0.12;
const MIN_BUY_SOL = 0.02;
const MAX_POSITIONS = 5;
const MAX_EXPOSURE_SOL = 0.8;

// Exits.
const STOP_LOSS = 0.88; // sell when value <= 78% of cost
const TRAIL_ARM = 1.15; // trailing stop arms at +45%
const TRAIL_DROP = 0.85; // sell when value falls to 72% of its peak
const HARD_TP = 4.0; // bank a 4x outright
const MAX_HOLD_SLOTS = 150; // ~6 minutes

interface Tape {
  creator: Pubkey;
  createdSlot: number;
  createPrice: number; // virtual quote / virtual token at create
  buys: number;
  buySol: number;
  sellSol: number;
  buyers: Set<Pubkey>;
  devSold: boolean;
  devBuySol: number;
}

interface Held {
  entrySlot: number;
  peakValue: number; // best estimated sell value, lamports
  selling: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const traded = new Set<Pubkey>();

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

/** Estimated SOL received for selling `tokens` into the curve, fees included. */
function sellValue(vq: bigint, vt: bigint, tokens: bigint): number {
  if (tokens === 0n || vt === 0n) return 0;
  const gross = (Number(vq) * Number(tokens)) / (Number(vt) + Number(tokens));
  return gross * 0.987; // ~1.25% curve fees + tx fee slack
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const slot = batch.slot;

  // Fold this batch's events into the per-curve tapes.
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      tapes.set(ev.mint, {
        creator: ev.creator,
        createdSlot: ev.slot,
        createPrice: priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
        buys: 0,
        buySol: 0,
        sellSol: 0,
        buyers: new Set(),
        devSold: false,
        devBuySol: 0,
      });
    } else if (ev.event === 'TradeEvent') {
      const t = tapes.get(ev.mint);
      if (!t) continue;
      const sol = Number(BigInt(ev.quote_amount)) / SOL;
      if (ev.is_buy) {
        t.buys++;
        t.buySol += sol;
        if (ev.user === t.creator) t.devBuySol += sol;
        else t.buyers.add(ev.user);
      } else {
        t.sellSol += sol;
        if (ev.user === t.creator) t.devSold = true;
      }
    }
  }

  // Prune stale tapes we never bought (keeps memory bounded over 6h).
  if (tapes.size > 4000) {
    for (const [mint, t] of tapes) {
      if (slot - t.createdSlot > MAX_AGE && !state.positions.has(mint)) tapes.delete(mint);
      if (tapes.size <= 3000) break;
    }
  }

  // ---- exits first -------------------------------------------------------
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: slot, peakValue: 0, selling: false };
      held.set(mint, h);
    }
    if (h.selling || !curve || curve.complete) continue;
    const cost = Number(pos.cost_lamports);
    const value = sellValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
    if (value > h.peakValue) h.peakValue = value;
    const tape = tapes.get(mint);
    const ratio = cost > 0 ? value / cost : 0;
    const exit =
      (tape?.devSold ?? false) ||
      ratio <= STOP_LOSS ||
      ratio >= HARD_TP ||
      (h.peakValue >= cost * TRAIL_ARM && value <= h.peakValue * TRAIL_DROP) ||
      slot - h.entrySlot >= MAX_HOLD_SLOTS;
    if (exit) {
      h.selling = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }
  }
  // Drop bookkeeping for positions that are gone.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !state.pending.size) held.delete(mint);
  }

  // ---- entries -----------------------------------------------------------
  let exposure = 0;
  for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / SOL;
  let openCount = state.positions.size;
  // Count pending buys against the position cap too.
  for (const p of state.pending.values()) if (p.order.side === 'buy') openCount++;

  if (openCount < MAX_POSITIONS && exposure < MAX_EXPOSURE_SOL) {
    // Rank fresh candidates by net inflow, strongest first.
    const candidates: { mint: Pubkey; net: number }[] = [];
    for (const [mint, t] of tapes) {
      const age = slot - t.createdSlot;
      if (age < MIN_AGE || age > MAX_AGE) continue;
      if (traded.has(mint) || state.positions.has(mint)) continue;
      if (t.devSold || t.buys < MIN_TRADES || t.buyers.size < MIN_BUYERS) continue;
      const net = t.buySol - t.sellSol;
      if (net < MIN_NET_SOL) continue;
      if (t.buySol > 0 && t.sellSol / t.buySol > MAX_SELL_RATIO) continue;
      candidates.push({ mint, net });
    }
    candidates.sort((a, b) => b.net - a.net);

    for (const { mint } of candidates) {
      if (openCount >= MAX_POSITIONS || exposure >= MAX_EXPOSURE_SOL) break;
      const curve = state.curves.get(mint);
      const t = tapes.get(mint);
      if (!curve || !t || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (t.createPrice <= 0) continue;
      const runup = price / t.createPrice;
      if (runup < MIN_RUNUP || runup > MAX_RUNUP) continue;
      // Respect the 1%-of-real-reserve order cap with headroom.
      const capSol = realSol * 0.009;
      const stake = Math.min(STAKE_SOL, capSol, MAX_EXPOSURE_SOL - exposure);
      if (stake < MIN_BUY_SOL) continue;
      traded.add(mint);
      held.set(mint, { entrySlot: slot, peakValue: 0, selling: false });
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(stake * SOL)),
        max_slippage_bps: 1500,
      });
      openCount++;
      exposure += stake;
    }
  }

  return orders.slice(0, 16);
}

await runBot({ onBatch });
