// Paper-replay bot: three sleeves over the pump.fun launch stream.
//  - launch: ride a fresh curve whose creator put real SOL in at birth
//  - runner: follow sustained net buying on a young, liquid curve
//  - probe:  small guardrail trades on fresh curves with net buying
// Everything is decided from the batch stream alone: no clock, no I/O,
// no randomness, so a replay of the same stream trades identically.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const sol = (n: number): number => n * SOL;

// ---- sleeve parameters -------------------------------------------------
const LAUNCH = {
  creatorBuyMin: sol(0.4),
  reserveMin: sol(1.0),
  buyersMin: 2,
  sellShareMax: 0.2,
  holdSlots: 20,
  takeProfit: 0.4,
  stopLoss: -0.1,
  bigSell: sol(0.3),
  bigSellPnlBelow: 0.05,
  staleSlots: 8,
};
const RUNNER = {
  ageMin: 3,
  ageMax: 900,
  reserveMin: sol(8),
  reserveMax: sol(72),
  windowSlots: 40,
  netBuyMin: sol(2.5),
  buyersMin: 8,
  buySellRatioMin: 2.5,
  costCap: sol(1.0),
  concurrentMax: 2,
  holdSlots: 1200,
  trailArm: 1.15,
  trailKeep: 0.82,
  stopLoss: -0.12,
  reversalSellMin: sol(0.5),
};
const PROBE = {
  size: sol(0.012),
  reserveMin: sol(1.5),
  reserveMinLate: sol(1.2),
  relaxAfterSlots: 20000,
  ageMax: 300,
  holdSlots: 12,
  takeProfit: 0.25,
  stopLoss: -0.08,
  target: 24,
};
const ENTRY_GATE = 75;
const MIN_BUY = sol(0.01);
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 10000;

// ---- local bookkeeping ---------------------------------------------------
type Sleeve = 'launch' | 'runner' | 'probe';

interface FlowSlice {
  slot: number;
  bought: number;
  sold: number;
  buyers: Set<string>;
}

interface CoinNote {
  creator: string;
  bornSlot: number;
  creatorSold: boolean;
  flow: FlowSlice[];
  lastBought: number;
  lastSold: number;
}

interface HeldNote {
  sleeve: Sleeve;
  enteredSlot: number;
  peakValue: number;
  exitPending: boolean;
  topUps: number;
}

interface BatchTally {
  createdHere: boolean;
  creatorBuy: number;
  creatorSell: number;
  bought: number;
  sold: number;
  buyers: Set<string>;
  biggestSell: number;
}

const coins = new Map<string, CoinNote>();
const held = new Map<string, HeldNote>();
const everBought = new Set<string>();
let firstSlot = -1;
let entriesMade = 0;
let probesDone = 0;

function freshTally(): BatchTally {
  return {
    createdHere: false,
    creatorBuy: 0,
    creatorSell: 0,
    bought: 0,
    sold: 0,
    buyers: new Set<string>(),
    biggestSell: 0,
  };
}

// Fold one batch of chain events into per-mint tallies, refreshing the
// coin notes as creates and trades stream past in chain order.
function foldEvents(batch: Batch): Map<string, BatchTally> {
  const tallies = new Map<string, BatchTally>();
  const tallyOf = (mint: string): BatchTally => {
    let t = tallies.get(mint);
    if (!t) {
      t = freshTally();
      tallies.set(mint, t);
    }
    return t;
  };
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      tallyOf(ev.mint).createdHere = true;
      coins.set(ev.mint, {
        creator: ev.creator,
        bornSlot: batch.slot,
        creatorSold: false,
        flow: [],
        lastBought: 0,
        lastSold: 0,
      });
    } else if (ev.event === 'TradeEvent') {
      const t = tallyOf(ev.mint);
      const amount = Number(BigInt(ev.quote_amount));
      const note = coins.get(ev.mint);
      if (ev.is_buy) {
        t.bought += amount;
        t.buyers.add(ev.user);
        if (note && ev.user === note.creator) t.creatorBuy += amount;
      } else {
        t.sold += amount;
        if (amount > t.biggestSell) t.biggestSell = amount;
        if (note && ev.user === note.creator) {
          t.creatorSell += amount;
          note.creatorSold = true;
        }
      }
    }
  }
  // Append this batch to each touched coin's flow history, trimmed to
  // the runner window.
  for (const [mint, t] of tallies) {
    const note = coins.get(mint);
    if (!note) continue;
    note.lastBought = t.bought;
    note.lastSold = t.sold;
    note.flow.push({
      slot: batch.slot,
      bought: t.bought,
      sold: t.sold,
      buyers: t.buyers,
    });
    while (note.flow.length > 0 && batch.slot - note.flow[0].slot > RUNNER.windowSlots) {
      note.flow.shift();
    }
  }
  return tallies;
}

function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side !== 'sell') continue;
    const note = held.get(fill.mint);
    if (!note) continue;
    if (fill.status === 'filled') {
      if (note.sleeve === 'probe') probesDone += 1;
      held.delete(fill.mint);
    } else {
      note.exitPending = false;
    }
  }
}

function sweepOldCoins(slot: number): void {
  if (slot % 2000 !== 0) return;
  for (const [mint, note] of coins) {
    if (!held.has(mint) && slot - note.bornSlot > 4000) coins.delete(mint);
  }
}

// Mark value of a holding at the curve's virtual reserves, in lamports.
function markValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves === 0n) return 0;
  return Number((pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves);
}

interface WindowFlow {
  bought: number;
  sold: number;
  buyers: number;
}

function windowFlow(note: CoinNote, slot: number): WindowFlow {
  let bought = 0;
  let sold = 0;
  const buyers = new Set<string>();
  for (const slice of note.flow) {
    if (slot - slice.slot > RUNNER.windowSlots) continue;
    bought += slice.bought;
    sold += slice.sold;
    for (const b of slice.buyers) buyers.add(b);
  }
  return { bought, sold, buyers: buyers.size };
}

// ---- one batch -----------------------------------------------------------
function decide(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrderInput[] = [];
  const caps = state.hello.caps;

  const tallies = foldEvents(batch);
  applyFills(batch);
  sweepOldCoins(slot);

  let cashLeft = Number(state.freeCashLamports());
  let slotsLeft = caps.max_open_positions - state.committedPositionCount();
  const txFee = Number(state.txFeeLamports());

  const queueSellAll = (mint: string): void => {
    const pos = state.positions.get(mint);
    const note = held.get(mint);
    if (!pos || !note || note.exitPending) return;
    if (orders.length >= caps.max_orders_per_batch) return;
    note.exitPending = true;
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  };

  // Queue a buy sized by the caller, clamped to the per-order reserve cap,
  // the cash on hand, the batch order cap and the open-position cap.
  // Returns true when the order was queued.
  const queueBuy = (mint: string, wanted: number, sleeve: Sleeve): boolean => {
    const cap = Number(state.maxBuyLamports(mint));
    const amount = Math.floor(Math.min(wanted, cap));
    if (amount < MIN_BUY) return false;
    if (cashLeft < amount + txFee) return false;
    if (orders.length >= caps.max_orders_per_batch) return false;
    const existing = held.get(mint);
    if (!existing && slotsLeft <= 0) return false;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(amount),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    cashLeft -= amount + txFee;
    if (existing) {
      existing.topUps += 1;
    } else {
      slotsLeft -= 1;
      held.set(mint, {
        sleeve,
        enteredSlot: slot,
        peakValue: 0,
        exitPending: false,
        topUps: 0,
      });
      everBought.add(mint);
      entriesMade += 1;
    }
    return true;
  };

  // -- exits first ---------------------------------------------------------
  for (const [mint, note] of [...held]) {
    const pos = state.positions.get(mint);
    if (!pos) continue;
    const coin = coins.get(mint);
    const tally = tallies.get(mint);
    const value = markValue(state, mint);
    if (value > note.peakValue) note.peakValue = value;
    const cost = Number(pos.cost_lamports);
    const pnl = cost > 0 ? value / cost - 1 : 0;
    const age = slot - note.enteredSlot;

    let leave = false;
    if (tally && tally.creatorSell > 0) leave = true;
    if (note.sleeve === 'launch') {
      if (age >= LAUNCH.holdSlots) leave = true;
      if (pnl >= LAUNCH.takeProfit) leave = true;
      if (pnl <= LAUNCH.stopLoss) leave = true;
      if (tally && tally.biggestSell > LAUNCH.bigSell && pnl < LAUNCH.bigSellPnlBelow) {
        leave = true;
      }
      if (coin && age >= LAUNCH.staleSlots && coin.lastBought === 0 && pnl < 0) {
        leave = true;
      }
    } else if (note.sleeve === 'probe') {
      if (age >= PROBE.holdSlots) leave = true;
      if (pnl >= PROBE.takeProfit) leave = true;
      if (pnl <= PROBE.stopLoss) leave = true;
    } else {
      if (pnl <= RUNNER.stopLoss) leave = true;
      if (note.peakValue > RUNNER.trailArm * cost && value < RUNNER.trailKeep * note.peakValue) {
        leave = true;
      }
      if (age >= RUNNER.holdSlots) leave = true;
      if (coin && tally && tally.sold > 2 * tally.bought && tally.sold > RUNNER.reversalSellMin) {
        leave = true;
      }
    }
    if (leave) queueSellAll(mint);
  }

  if (entriesMade >= ENTRY_GATE) return orders;

  // -- runner sleeve ---------------------------------------------------------
  let runnersHeld = 0;
  for (const note of held.values()) if (note.sleeve === 'runner') runnersHeld += 1;

  interface RunnerCandidate {
    mint: string;
    netBuy: number;
  }
  const candidates: RunnerCandidate[] = [];
  for (const mint of tallies.keys()) {
    const coin = coins.get(mint);
    if (!coin || coin.creatorSold) continue;
    const age = slot - coin.bornSlot;
    if (age < RUNNER.ageMin || age > RUNNER.ageMax) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const reserve = Number(curve.real_quote_reserves);
    if (reserve < RUNNER.reserveMin || reserve > RUNNER.reserveMax) continue;
    const flow = windowFlow(coin, slot);
    const netBuy = flow.bought - flow.sold;
    if (netBuy < RUNNER.netBuyMin) continue;
    if (flow.buyers < RUNNER.buyersMin) continue;
    if (flow.sold > 0 && flow.bought / flow.sold < RUNNER.buySellRatioMin) continue;
    candidates.push({ mint, netBuy });
  }
  candidates.sort((a, b) => b.netBuy - a.netBuy);

  for (const cand of candidates) {
    const existing = held.get(cand.mint);
    if (existing && existing.sleeve !== 'runner') continue;
    if (!existing && runnersHeld >= RUNNER.concurrentMax) continue;
    const pos = state.positions.get(cand.mint);
    const spent = pos ? Number(pos.cost_lamports) : 0;
    if (spent >= RUNNER.costCap) continue;
    const wanted = Math.min(Number(state.maxBuyLamports(cand.mint)), RUNNER.costCap - spent);
    if (queueBuy(cand.mint, wanted, 'runner') && !existing) runnersHeld += 1;
  }

  // -- launch sleeve ---------------------------------------------------------
  for (const [mint, tally] of tallies) {
    if (!tally.createdHere) continue;
    if (everBought.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (tally.creatorBuy < LAUNCH.creatorBuyMin) continue;
    if (Number(curve.real_quote_reserves) < LAUNCH.reserveMin) continue;
    if (tally.buyers.size < LAUNCH.buyersMin) continue;
    if (tally.sold > LAUNCH.sellShareMax * tally.bought) continue;
    queueBuy(mint, Number(state.maxBuyLamports(mint)), 'launch');
  }

  // -- probe sleeve ----------------------------------------------------------
  let probesHeld = 0;
  for (const note of held.values()) if (note.sleeve === 'probe') probesHeld += 1;
  let probesWanted = PROBE.target - probesDone - probesHeld;
  if (probesWanted > 0) {
    const reserveFloor =
      slot - firstSlot > PROBE.relaxAfterSlots ? PROBE.reserveMinLate : PROBE.reserveMin;
    for (const [mint, tally] of tallies) {
      if (probesWanted <= 0 || slotsLeft <= 1) break;
      if (everBought.has(mint) || held.has(mint)) continue;
      const coin = coins.get(mint);
      if (!coin || coin.creatorSold) continue;
      if (slot - coin.bornSlot > PROBE.ageMax) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (Number(curve.real_quote_reserves) < reserveFloor) continue;
      if (tally.bought <= tally.sold) continue;
      if (queueBuy(mint, PROBE.size, 'probe')) probesWanted -= 1;
    }
  }

  return orders;
}

await runBot({
  onBatch: (state: BotState, batch: Batch): OrderInput[] => decide(state, batch),
});
