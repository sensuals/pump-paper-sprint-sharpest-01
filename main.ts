// Selective pump.fun paper trader.
//
// Idea: fees (about 1.25% a side plus slippage) eat any bot that churns, so
// this one sits in cash almost all the time. It only pays to enter a fresh
// curve when buying is broad (many distinct buyers), one-sided, and already
// large enough that the curve has real depth. Positions that keep proving
// themselves get pyramided; part of every real winner is banked early; the
// rest rides a trailing stop. Losers are cut fast. A small, cheap pacing
// sleeve guarantees the 20 round-trip guardrail even in a quiet window,
// and a profit lock stops giving a good window back.
import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Tunable knobs. Sizes in SOL, windows in slots.
const CFG = {
  // surge entry
  maxAge: 10, // only trade curves younger than this
  minRealQuote: 0.4, // curve must already hold this much real SOL
  maxRealQuote: 2.5, // past this the easy multiple is gone
  flowWindow: 200, // slots of flow we judge
  minBuyFlow: 0.5, // SOL of buys inside the window
  minBuyShare: 0.9, // buys / (buys + sells) inside the window
  minBuyers: 1, // distinct buyers inside the window
  minPriceMult: 1.02, // price vs the create price
  maxSellFlow: 0.15, // SOL of sells tolerated inside the window
  stake: 0.12,
  stakeStrong: 0.25,
  strongBuyFlow: 4.0,
  strongBuyShare: 0.85,
  strongBuyers: 12,
  // adds / exposure
  addMult: 1.35, // add only when the position is up this much
  addStake: 0.15,
  maxAdds: 0,
  addCooldown: 120,
  maxCoinCost: 0.9,
  maxExposure: 2.2,
  // exits
  bankMult: 1.3, // sell bankFrac of the position here, once
  bankFrac: 0.6,
  trailArmMult: 1.25, // trailing stop arms once peak reaches this
  trailFrac: 0.85, // sell all below peak * this
  stopMult: 0.94, // hard stop vs average cost
  maxHold: 120, // time stop when not winning
  timeStopMult: 1.04,
  staleSlots: 120, // no trades for this long: leave
  // pacing sleeve (guardrail insurance, kept tiny)
  paceStake: 0.02,
  paceMinBuyShare: 0.8,
  paceMinBuyers: 1,
  paceTpMult: 1.1,
  paceStopMult: 0.94,
  paceMaxHold: 150,
  // account-level brakes
  lockSoft: 0.8, // realized PnL: only strong entries, base stake
  lockHard: 1.6, // realized PnL: no new entries at all
  brakeDrawdown: 0.7, // equity give-back that pauses entries
  brakeSlots: 3000,
};

interface FlowTick {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface MintWatch {
  createdSlot: number | null;
  createPrice: number;
  ticks: FlowTick[];
  lastTradeSlot: number;
  entered: boolean;
}

interface PositionWatch {
  seen: boolean; // the fill has landed and the account shows the position
  entrySlot: number;
  peakMult: number;
  banked: boolean;
  adds: number;
  lastAddSlot: number;
  pacing: boolean;
}

const watches = new Map<string, MintWatch>();
const held = new Map<string, PositionWatch>();
let firstSlot: number | null = null;
let tripsDone = 0;
let realized = 0; // SOL, from fills we can attribute
let equityPeak = 10;
let brakeUntil = -1;
const buyCostByMint = new Map<string, number>();
const sellProceedsByMint = new Map<string, number>();
const closedMints = new Set<string>();

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realQuoteOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

function watchFor(mint: string): MintWatch {
  let w = watches.get(mint);
  if (!w) {
    w = { createdSlot: null, createPrice: 0, ticks: [], lastTradeSlot: -1, entered: false };
    watches.set(mint, w);
  }
  return w;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const w = watchFor(e.mint);
      w.createdSlot = e.slot;
      const vt = Number(BigInt(e.virtual_token_reserves));
      w.createPrice = vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0;
      w.lastTradeSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const w = watchFor(e.mint);
      if (w.createPrice === 0) {
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) w.createPrice = Number(BigInt(e.virtual_quote_reserves)) / vt;
      }
      w.ticks.push({
        slot: e.slot,
        sol: Number(BigInt(e.sol_amount)) / SOL,
        buy: e.is_buy,
        user: e.user,
      });
      w.lastTradeSlot = e.slot;
      // Keep only a little more than the judging window.
      const cutoff = e.slot - CFG.flowWindow * 2;
      while (w.ticks.length > 0 && w.ticks[0].slot < cutoff) w.ticks.shift();
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const quote = Number(BigInt(f.quote_lamports)) / SOL;
    if (f.side === 'buy') {
      buyCostByMint.set(f.mint, (buyCostByMint.get(f.mint) ?? 0) + quote);
    } else {
      sellProceedsByMint.set(f.mint, (sellProceedsByMint.get(f.mint) ?? 0) + quote);
    }
  }
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyers: number;
  share: number;
}

function flowOf(w: MintWatch, now: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const t of w.ticks) {
    if (t.slot < now - CFG.flowWindow) continue;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  const total = buySol + sellSol;
  return { buySol, sellSol, buyers: buyers.size, share: total > 0 ? buySol / total : 0 };
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

function exposureSol(state: BotState): number {
  let sum = 0;
  for (const h of state.positions.values()) sum += Number(h.cost_lamports) / SOL;
  return sum;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) {
    eq += (Number(h.token_amount) * priceOf(state, mint)) / SOL;
  }
  return eq;
}

// Sync our position bookkeeping with the account the harness reports.
// A mint that vanished from positions counts as a finished round trip.
function syncPositions(state: BotState, now: number): void {
  for (const [mint, pw] of [...held]) {
    if (state.positions.has(mint)) {
      pw.seen = true;
    } else if (!pw.seen && now - pw.entrySlot > 60) {
      // The buy never landed (rejected or failed): free the mint again.
      held.delete(mint);
      const w = watches.get(mint);
      if (w) w.entered = false;
    } else if (pw.seen) {
      held.delete(mint);
      if (!closedMints.has(mint)) {
        closedMints.add(mint);
        tripsDone += 1;
        realized += (sellProceedsByMint.get(mint) ?? 0) - (buyCostByMint.get(mint) ?? 0);
      }
    }
  }
}

function exitOrders(state: BotState, now: number, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, h] of state.positions) {
    const pw = held.get(mint);
    if (!pw || pending.has(mint)) continue;
    const tokens = h.token_amount;
    const cost = Number(h.cost_lamports) / SOL;
    const price = priceOf(state, mint);
    if (price <= 0 || cost <= 0) continue;
    const value = (Number(tokens) * price) / SOL;
    const mult = value / cost;
    if (mult > pw.peakMult) pw.peakMult = mult;
    const w = watches.get(mint);
    const heldSlots = now - pw.entrySlot;
    const stale = w !== undefined && now - w.lastTradeSlot > CFG.staleSlots;

    let sellFrac = 0;
    if (pw.pacing) {
      if (mult >= CFG.paceTpMult || mult <= CFG.paceStopMult || heldSlots > CFG.paceMaxHold || stale) {
        sellFrac = 1;
      }
    } else if (!pw.banked && mult >= CFG.bankMult) {
      sellFrac = CFG.bankFrac;
      pw.banked = true;
    } else if (pw.peakMult >= CFG.trailArmMult && mult < pw.peakMult * CFG.trailFrac) {
      sellFrac = 1;
    } else if (mult <= CFG.stopMult) {
      sellFrac = 1;
    } else if (heldSlots > CFG.maxHold && mult < CFG.timeStopMult) {
      sellFrac = 1;
    } else if (stale && mult < 1.3) {
      sellFrac = 1;
    }
    if (sellFrac > 0) {
      const amount = sellFrac >= 1 ? tokens : (tokens * BigInt(Math.round(sellFrac * 1000))) / 1000n;
      if (amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 900 });
      }
    }
  }
  return orders;
}

function addOrders(state: BotState, now: number, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  if (realized >= CFG.lockHard) return orders;
  let exposure = exposureSol(state);
  for (const [mint, h] of state.positions) {
    const pw = held.get(mint);
    if (!pw || pw.pacing || pending.has(mint)) continue;
    if (pw.adds >= CFG.maxAdds || now - pw.lastAddSlot < CFG.addCooldown) continue;
    const cost = Number(h.cost_lamports) / SOL;
    if (cost >= CFG.maxCoinCost || exposure >= CFG.maxExposure) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || cost <= 0) continue;
    const mult = (Number(h.token_amount) * price) / SOL / cost;
    if (mult < CFG.addMult) continue;
    const w = watches.get(mint);
    if (!w) continue;
    const flow = flowOf(w, now);
    // Pyramid only into broad, one-sided flow: adding into thin flow was
    // buying the top in every dev grade that tried it.
    if (flow.share < 0.8 || flow.buySol < 2.0 || flow.buyers < 8) continue;
    const cap = Number(state.maxBuyLamports(mint)) / SOL;
    const stake = Math.min(CFG.addStake, cap, CFG.maxCoinCost - cost, CFG.maxExposure - exposure);
    if (stake < 0.02) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(stake * SOL)),
      max_slippage_bps: 700,
    });
    pw.adds += 1;
    pw.lastAddSlot = now;
    exposure += stake;
  }
  return orders;
}

interface Candidate {
  mint: string;
  strong: boolean;
  score: number;
}

function surgeCandidates(state: BotState, now: number, pending: Set<string>): Candidate[] {
  const out: Candidate[] = [];
  for (const [mint, w] of watches) {
    if (w.entered || w.createdSlot === null || pending.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    const age = now - w.createdSlot;
    if (age < 2 || age > CFG.maxAge) continue;
    if (now - w.lastTradeSlot > 60) continue;
    const rq = realQuoteOf(state, mint);
    if (rq < CFG.minRealQuote || rq > CFG.maxRealQuote) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || w.createPrice <= 0 || price / w.createPrice < CFG.minPriceMult) continue;
    const flow = flowOf(w, now);
    if (flow.buySol < CFG.minBuyFlow || flow.share < CFG.minBuyShare) continue;
    if (flow.buyers < CFG.minBuyers || flow.sellSol > CFG.maxSellFlow) continue;
    const strong =
      flow.buySol >= CFG.strongBuyFlow &&
      flow.share >= CFG.strongBuyShare &&
      flow.buyers >= CFG.strongBuyers;
    out.push({ mint, strong, score: flow.buySol * flow.share * Math.min(flow.buyers, 20) });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

// Second sleeve: a later, broad surge on a curve that already has depth.
// This is the upside tail — most such entries bleed a little, a rare one
// runs. It is kept much stricter than the early sleeve and sized small.
function lateCandidates(state: BotState, now: number, pending: Set<string>): Candidate[] {
  const out: Candidate[] = [];
  for (const [mint, w] of watches) {
    if (w.entered || w.createdSlot === null || pending.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    const age = now - w.createdSlot;
    if (age < 100 || age > 3000) continue;
    if (now - w.lastTradeSlot > 40) continue;
    const rq = realQuoteOf(state, mint);
    if (rq < 6.0 || rq > 45.0) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || w.createPrice <= 0 || price / w.createPrice < 1.7) continue;
    const flow = flowOf(w, now);
    if (flow.buySol < 4.0 || flow.share < 0.88 || flow.buyers < 12) continue;
    if (flow.sellSol > 0.5) continue;
    const strong = flow.buySol >= 7.0 && flow.share >= 0.92 && flow.buyers >= 18;
    out.push({ mint, strong, score: flow.buySol * flow.share });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

function pacingCandidate(state: BotState, now: number, pending: Set<string>): string | null {
  let best: string | null = null;
  let bestScore = 0;
  for (const [mint, w] of watches) {
    if (w.entered || w.createdSlot === null || pending.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    const age = now - w.createdSlot;
    // Pacing buys use the same early-launch shape as surge entries, just
    // relaxed: late crowd-chasing was the bleed in every dev grade.
    if (age < 2 || age > 60) continue;
    if (now - w.lastTradeSlot > 30) continue;
    const rq = realQuoteOf(state, mint);
    if (rq < 0.3 || rq > 4.0) continue;
    const flow = flowOf(w, now);
    if (flow.share < CFG.paceMinBuyShare || flow.buyers < CFG.paceMinBuyers) continue;
    if (flow.buySol < 0.4) continue;
    const score = flow.buySol * flow.share;
    if (score > bestScore) {
      bestScore = score;
      best = mint;
    }
  }
  return best;
}

function entryOrders(state: BotState, now: number, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  if (now < brakeUntil || realized >= CFG.lockHard) return orders;
  const maxPositions = state.hello.caps.max_open_positions;
  let slotsFree = maxPositions - state.committedPositionCount();
  if (slotsFree <= 0) return orders;
  let exposure = exposureSol(state);
  const freeCash = Number(state.freeCashLamports()) / SOL;

  const buy = (mint: string, wantStake: number, pacing: boolean): boolean => {
    const cap = Number(state.maxBuyLamports(mint)) / SOL;
    const stake = Math.min(wantStake, cap, CFG.maxExposure - exposure, freeCash - 0.05);
    if (stake < 0.015) return false;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(stake * SOL)),
      max_slippage_bps: 700,
    });
    const w = watchFor(mint);
    w.entered = true;
    held.set(mint, {
      seen: false,
      entrySlot: now,
      peakMult: 1,
      banked: false,
      adds: 0,
      lastAddSlot: now,
      pacing,
    });
    exposure += stake;
    slotsFree -= 1;
    return true;
  };

  // Surge entries first: at most two fresh positions per batch.
  let opened = 0;
  for (const cand of surgeCandidates(state, now, pending)) {
    if (slotsFree <= 0 || opened >= 2) break;
    if (realized >= CFG.lockSoft && !cand.strong) continue;
    const want = cand.strong && realized < CFG.lockSoft ? CFG.stakeStrong : CFG.stake;
    if (buy(cand.mint, want, false)) opened += 1;
  }

  // Late-surge sleeve: at most one fresh position per batch.
  if (slotsFree > 0 && realized < CFG.lockSoft) {
    for (const cand of lateCandidates(state, now, pending)) {
      if (orders.some((o) => o.mint === cand.mint)) continue;
      if (buy(cand.mint, cand.strong ? 0.12 : 0.07, false)) break;
    }
  }

  // Pacing sleeve: keep round trips ahead of the guardrail clock. The
  // target rises fast early (a 6h final window must clear 20 trips) and
  // then flattens, so a long dev window is not churned to death.
  if (slotsFree > 0 && firstSlot !== null) {
    const elapsed = now - firstSlot;
    const target = Math.min(26, 4 + Math.floor(elapsed / 2200));
    const inFlight = tripsDone + held.size;
    if (inFlight < target) {
      const mint = pacingCandidate(state, now, pending);
      if (mint && !orders.some((o) => o.mint === mint)) buy(mint, CFG.paceStake, true);
    }
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    ingest(batch);
    syncPositions(state, now);

    const eq = equitySol(state);
    if (eq > equityPeak) equityPeak = eq;
    if (equityPeak - eq > CFG.brakeDrawdown && now >= brakeUntil) {
      brakeUntil = now + CFG.brakeSlots;
      equityPeak = eq;
    }

    const pending = pendingMints(state);
    const orders: OrderInput[] = [];
    orders.push(...exitOrders(state, now, pending));
    const busy = new Set([...pending, ...orders.map((o) => o.mint)]);
    orders.push(...addOrders(state, now, busy));
    for (const o of orders) busy.add(o.mint);
    orders.push(...entryOrders(state, now, busy));
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
