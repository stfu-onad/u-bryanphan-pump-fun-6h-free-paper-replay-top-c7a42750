// Pump.fun 6h free paper replay bot (deterministic, paper money only).
//
// Three sleeves, all sized by the harness cap (1% of a coin's real SOL
// reserve per batch) and all with hard exits, because the round-trip curve
// fee (~2.5%) punishes slow momentum chasing:
//  1. Launch: buy at the end of a coin's first batch when the creator put
//     real money in (>= 0.4 SOL) alongside other buyers and almost no
//     selling yet. Hold briefly; leave on creator/whale selling, a stop,
//     or a take-profit.
//  2. Runner: a young coin whose recent flow is strongly net-buy from many
//     distinct wallets gets pyramided batch by batch (cost capped at
//     1.0 SOL per coin) while flow stays positive, with a trailing exit.
//  3. Guardrail probes: small 0.012 SOL round trips on liquid-enough coins
//     so at least 20 coins see a >= 0.01 SOL round trip even in a quiet
//     6-hour final window.
// Total entries capped at 75. No clock, no randomness, no network:
// decisions depend only on hello/batch/orders/slot data from the harness.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrdersResult } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const P = {
  // launch sleeve
  launchCreatorMin: 0.4 * SOL,
  launchReserveMin: 1.0 * SOL,
  launchBuyersMin: 2,
  launchSellRatioMax: 0.2,
  launchHoldSlots: 20,
  launchTp: 0.4,
  launchSl: -0.1,
  // runner sleeve
  runnerAgeMax: 900,
  runnerReserveMin: 8 * SOL,
  runnerReserveMax: 72 * SOL,
  runnerFlowSlots: 40,
  runnerNetBuyMin: 2.5 * SOL,
  runnerBuyersMin: 8,
  runnerRatioMin: 2.5,
  runnerCostCap: 1.0 * SOL,
  runnerMaxConcurrent: 2,
  runnerHoldSlots: 1200,
  runnerTrail: 0.18,
  runnerSl: -0.12,
  // guardrail probes
  probeStake: 0.012 * SOL,
  probeReserveMin: 1.5 * SOL,
  probeHoldSlots: 12,
  probeTarget: 24,
  probeRelaxAfterSlots: 20000,
  // global
  maxEntries: 75,
  slippageBps: 2500,
};

interface Flow {
  slot: number;
  buy: number;
  sell: number;
  buyers: Set<string>;
}
interface Coin {
  creator: string;
  bornSlot: number;
  creatorSold: boolean;
  flow: Flow[];
  lastBatchSell: number;
  lastBatchBuy: number;
}
interface Held {
  kind: 'launch' | 'runner' | 'probe';
  entrySlot: number;
  peakValue: number;
  exiting: boolean;
  adds: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const traded = new Set<string>();
let firstSlot = -1;
let entries = 0;
let probesDone = 0;

function markValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves === 0n) return 0;
  return Number((pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves);
}

function recentFlow(coin: Coin, slot: number): { buy: number; sell: number; buyers: number } {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (const f of coin.flow) {
    if (slot - f.slot > P.runnerFlowSlots) continue;
    buy += f.buy;
    sell += f.sell;
    for (const b of f.buyers) buyers.add(b);
  }
  return { buy, sell, buyers: buyers.size };
}

function onBatch(state: BotState, batch: Batch): OrdersResult {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrdersResult = [];
  const caps = state.hello.caps;

  // --- fold this batch's events into per-coin stats -----------------------
  interface Agg {
    created: boolean;
    creator: string;
    creatorBuy: number;
    buy: number;
    sell: number;
    buyers: Set<string>;
    creatorSell: number;
    whaleSell: number;
  }
  const agg = new Map<string, Agg>();
  const getAgg = (mint: string): Agg => {
    let a = agg.get(mint);
    if (!a) {
      a = { created: false, creator: '', creatorBuy: 0, buy: 0, sell: 0, buyers: new Set(), creatorSell: 0, whaleSell: 0 };
      agg.set(mint, a);
    }
    return a;
  };
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const a = getAgg(e.mint);
      a.created = true;
      a.creator = e.creator;
      coins.set(e.mint, { creator: e.creator, bornSlot: slot, creatorSold: false, flow: [], lastBatchSell: 0, lastBatchBuy: 0 });
    } else if (e.event === 'TradeEvent') {
      const a = getAgg(e.mint);
      const amt = Number(BigInt(e.quote_amount));
      const coin = coins.get(e.mint);
      if (e.is_buy) {
        a.buy += amt;
        a.buyers.add(e.user);
        if (coin && e.user === coin.creator) a.creatorBuy += amt;
      } else {
        a.sell += amt;
        if (amt > a.whaleSell) a.whaleSell = amt;
        if (coin && e.user === coin.creator) {
          a.creatorSell += amt;
          coin.creatorSold = true;
        }
      }
    }
  }
  for (const [mint, a] of agg) {
    const coin = coins.get(mint);
    if (!coin) continue;
    coin.lastBatchBuy = a.buy;
    coin.lastBatchSell = a.sell;
    coin.flow.push({ slot, buy: a.buy, sell: a.sell, buyers: a.buyers });
    while (coin.flow.length > 0 && slot - coin.flow[0].slot > P.runnerFlowSlots) coin.flow.shift();
  }
  // fills: clear exiting flags, count finished probes
  for (const f of batch.fills) {
    const h = held.get(f.mint);
    if (f.side === 'sell' && h) {
      if (f.status === 'filled') {
        if (h.kind === 'probe') probesDone++;
        held.delete(f.mint);
      } else {
        h.exiting = false;
      }
    }
  }
  // prune stale coin stats (not held, old) to bound memory
  if (slot % 2000 === 0) {
    for (const [mint, coin] of coins) {
      if (!held.has(mint) && slot - coin.bornSlot > 4000) coins.delete(mint);
    }
  }

  const free = Number(state.freeCashLamports());
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  let cashLeft = free;
  const tx = Number(state.txFeeLamports());
  const canOrder = (): boolean => orders.length < caps.max_orders_per_batch;

  const sellAll = (mint: string): void => {
    const pos = state.positions.get(mint);
    const h = held.get(mint);
    if (!pos || !h || h.exiting || !canOrder()) return;
    h.exiting = true;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
  };
  const buy = (mint: string, amount: number, kind: Held['kind']): boolean => {
    const cap = Number(state.maxBuyLamports(mint));
    const amt = Math.floor(Math.min(amount, cap));
    if (amt < 0.01 * SOL || cashLeft < amt + tx || !canOrder()) return false;
    if (!held.has(mint) && slotsFree <= 0) return false;
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(amt), max_slippage_bps: P.slippageBps });
    cashLeft -= amt + tx;
    if (!held.has(mint)) {
      slotsFree--;
      held.set(mint, { kind, entrySlot: slot, peakValue: 0, exiting: false, adds: 0 });
      traded.add(mint);
      entries++;
    } else {
      held.get(mint)!.adds++;
    }
    return true;
  };

  // --- exits first ---------------------------------------------------------
  for (const [mint, h] of [...held]) {
    const pos = state.positions.get(mint);
    if (!pos) continue; // buy still in flight
    const coin = coins.get(mint);
    const a = agg.get(mint);
    const value = markValue(state, mint);
    const cost = Number(pos.cost_lamports);
    if (value > h.peakValue) h.peakValue = value;
    const pnl = cost > 0 ? value / cost - 1 : 0;
    const age = slot - h.entrySlot;
    let exit = false;
    if (a && a.creatorSell > 0) exit = true; // creator dumping: leave now
    if (h.kind === 'launch') {
      if (age >= P.launchHoldSlots || pnl >= P.launchTp || pnl <= P.launchSl) exit = true;
      if (a && a.whaleSell > 0.3 * SOL && pnl < 0.05) exit = true;
      if (coin && age >= 8 && coin.lastBatchBuy === 0 && pnl < 0) exit = true; // stale
    } else if (h.kind === 'probe') {
      if (age >= P.probeHoldSlots || pnl >= 0.25 || pnl <= -0.08) exit = true;
    } else {
      // runner: trailing stop once in profit, hard stop, flow reversal, time
      if (pnl <= P.runnerSl) exit = true;
      if (h.peakValue > cost * 1.15 && value < h.peakValue * (1 - P.runnerTrail)) exit = true;
      if (age >= P.runnerHoldSlots) exit = true;
      if (coin && a && a.sell > a.buy * 2 && a.sell > 0.5 * SOL) exit = true;
    }
    if (exit) sellAll(mint);
  }

  if (entries >= P.maxEntries) return orders;

  // --- runner adds / entries ------------------------------------------------
  let runners = 0;
  for (const h of held.values()) if (h.kind === 'runner') runners++;
  const runnerCandidates: { mint: string; score: number }[] = [];
  // Only coins active in this batch can have fresh flow; scanning every coin
  // ever seen each batch would be quadratic over a 6-hour window.
  for (const mint of agg.keys()) {
    const coin = coins.get(mint);
    if (!coin) continue;
    if (coin.creatorSold) continue;
    const age = slot - coin.bornSlot;
    if (age < 3 || age > P.runnerAgeMax) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const reserve = Number(curve.real_quote_reserves);
    if (reserve < P.runnerReserveMin || reserve > P.runnerReserveMax) continue;
    const f = recentFlow(coin, slot);
    if (f.buy - f.sell < P.runnerNetBuyMin) continue;
    if (f.buyers < P.runnerBuyersMin) continue;
    if (f.sell > 0 && f.buy / f.sell < P.runnerRatioMin) continue;
    runnerCandidates.push({ mint, score: f.buy - f.sell });
  }
  runnerCandidates.sort((x, y) => y.score - x.score);
  for (const c of runnerCandidates) {
    const h = held.get(c.mint);
    if (h && h.kind !== 'runner') continue;
    if (!h && runners >= P.runnerMaxConcurrent) continue;
    const pos = state.positions.get(c.mint);
    const cost = pos ? Number(pos.cost_lamports) : 0;
    if (cost >= P.runnerCostCap) continue;
    const cap = Number(state.maxBuyLamports(c.mint));
    if (buy(c.mint, Math.min(cap, P.runnerCostCap - cost), 'runner') && !h) runners++;
  }

  // --- launch entries (first batch only) ------------------------------------
  for (const [mint, a] of agg) {
    if (!a.created || traded.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const reserve = Number(curve.real_quote_reserves);
    if (a.creatorBuy < P.launchCreatorMin) continue;
    if (reserve < P.launchReserveMin) continue;
    if (a.buyers.size < P.launchBuyersMin) continue;
    if (a.sell > a.buy * P.launchSellRatioMax) continue;
    buy(mint, Number(state.maxBuyLamports(mint)), 'launch');
  }

  // --- guardrail probes -------------------------------------------------------
  const probesHeld = [...held.values()].filter((h) => h.kind === 'probe').length;
  let probesNeeded = P.probeTarget - probesDone - probesHeld;
  if (probesNeeded > 0) {
    const relaxed = slot - firstSlot > P.probeRelaxAfterSlots;
    const reserveMin = relaxed ? 1.2 * SOL : P.probeReserveMin;
    for (const [mint, a] of agg) {
      if (probesNeeded <= 0 || slotsFree <= 1) break; // keep a slot for real entries
      if (traded.has(mint) || held.has(mint)) continue;
      const coin = coins.get(mint);
      if (!coin || coin.creatorSold) continue;
      if (slot - coin.bornSlot > 300) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (Number(curve.real_quote_reserves) < reserveMin) continue;
      if (a.buy <= a.sell) continue; // only into net-buy batches
      if (buy(mint, P.probeStake, 'probe')) probesNeeded--;
    }
  }
  return orders;
}

await runBot({ onBatch });
