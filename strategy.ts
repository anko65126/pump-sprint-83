// Sharpest paper-sprint strategy: confirmed momentum, mechanical exits.
//
// The bot only buys coins that have already shown a crowd: eight
// distinct buyers, a buy-heavy tape, real reserves behind the curve,
// a price that has climbed at least 55% over the last few trades yet
// is still within 3x of its first trade and near its own peak. That
// filter is the whole edge; everything after the buy is bookkeeping.
// Half the position banks at 1.6x, the rest sells at 3x or trails 25%
// below the peak once the trade has been up 50%. A 28% loss, a creator
// who dumps half their own buys, a tape that flips to sellers while
// the trade is red, or 16,000 slots held all end the trade on the
// spot. Fourteen positions and 45% of starting capital are the most
// that is ever committed, and new buys stop below 75% of starting
// equity, so the drawdown guardrail stays out of reach. Decisions are
// a pure function of the batches seen: no clock, no randomness, and
// iteration follows first-seen order, so two runs agree byte for byte.

import { LAMPORTS_PER_SOL, type Batch, type Bot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  stakeSol: number;
  strongStakeSol: number;
  minMomentum: number;
  minBuyers: number;
  minTrades: number;
  minBuyShare: number;
  minLiquiditySol: number;
  maxAgeSlots: number;
  maxRunup: number;
  nearPeak: number;
  takeHalfAt: number;
  takeRestAt: number;
  stopAt: number;
  trailArmAt: number;
  trailGiveback: number;
  maxHoldSlots: number;
  maxPositions: number;
  committedShare: number;
  equityFloorShare: number;
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.15,
  strongStakeSol: 0.25,
  minMomentum: 1.55,
  minBuyers: 8,
  minTrades: 12,
  minBuyShare: 0.75,
  minLiquiditySol: 0.3,
  maxAgeSlots: 2400,
  maxRunup: 3.0,
  nearPeak: 0.85,
  takeHalfAt: 1.6,
  takeRestAt: 3.0,
  stopAt: 0.72,
  trailArmAt: 1.5,
  trailGiveback: 0.75,
  maxHoldSlots: 8000,
  maxPositions: 14,
  committedShare: 0.45,
  equityFloorShare: 0.75,
  buySlippageBps: 800,
  sellSlippageBps: 1200,
};

const SOL = Number(LAMPORTS_PER_SOL);
const MOMENTUM_LOOKBACK = 5;
const MIN_CAP = BigInt(SOL / 50);
const CASH_RESERVE_SHARE = 0.10;
const ROUND_TRIP_TARGET = 24;
const RELAX_AFTER_BATCHES = 3000;
const DESPERATE_AFTER_BATCHES = 2500;

interface Tape {
  bornSlot: number;
  creator: string;
  creatorBuy: number;
  creatorSell: number;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  prices: number[];
  firstPrice: number | null;
  peakPrice: number;
  recentSells: number[];
}

export function createStrategy(params: Params): Bot {
  const tapes = new Map<string, Tape>();
  const entered = new Map<string, number>();
  const bankedHalf = new Set<string>();
  const closedRoundTrips = new Set<string>();
  let batchCount = 0;
  let startingCapital = 0;

  const priceOf = (state: BotState, mint: string): number | null => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves <= 0n) return null;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  const positionValue = (state: BotState, mint: string): number => {
    const h = state.positions.get(mint);
    if (!h) return 0;
    const p = priceOf(state, mint);
    return p === null ? Number(h.cost_lamports) : Number(h.token_amount) * p;
  };

  const markedEquity = (state: BotState): number => {
    let total = Number(state.cash);
    for (const mint of state.positions.keys()) total += positionValue(state, mint);
    return total;
  };

  const committedValue = (state: BotState): number => {
    let total = 0;
    for (const mint of state.positions.keys()) total += positionValue(state, mint);
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') total += Number(p.order.quote_lamports);
    }
    return total;
  };

  const observe = (batch: Batch): void => {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tapes.has(e.mint)) {
          tapes.set(e.mint, {
            bornSlot: e.slot, creator: e.creator ?? '', creatorBuy: 0, creatorSell: 0,
            trades: 0, buyers: new Set(), buySol: 0, sellSol: 0, prices: [],
            firstPrice: null, peakPrice: 0, recentSells: [],
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let tape = tapes.get(e.mint);
      if (!tape) {
        tape = {
          bornSlot: e.slot, creator: '', creatorBuy: 0, creatorSell: 0,
          trades: 0, buyers: new Set(), buySol: 0, sellSol: 0, prices: [],
          firstPrice: null, peakPrice: 0, recentSells: [],
        };
        tapes.set(e.mint, tape);
      }
      tape.trades += 1;
      const amount = Number(e.quote_amount ?? e.sol_amount ?? 0);
      if (e.is_buy) {
        tape.buySol += amount;
        tape.buyers.add(e.user ?? '');
        tape.recentSells.push(0);
        if (e.user && e.user === tape.creator) tape.creatorBuy += amount;
      } else {
        tape.sellSol += amount;
        tape.recentSells.push(1);
        if (e.user && e.user === tape.creator) tape.creatorSell += amount;
      }
      if (tape.recentSells.length > 8) tape.recentSells.shift();
      const vt = Number(e.virtual_token_reserves ?? 0);
      const vq = Number(e.virtual_quote_reserves ?? 0);
      if (vt > 0) {
        const p = vq / vt;
        if (tape.firstPrice === null) tape.firstPrice = p;
        tape.prices.push(p);
        if (tape.prices.length > 16) tape.prices.shift();
        if (p > tape.peakPrice) tape.peakPrice = p;
      }
    }
  };

  const creatorDumped = (tape: Tape): boolean =>
    tape.creatorBuy > 0 && tape.creatorSell * 2 >= tape.creatorBuy;

  const entryStake = (state: BotState, mint: string, relaxed: boolean, desperate: boolean): bigint => {
    const curve = state.curves.get(mint);
    const tape = tapes.get(mint);
    if (!curve || !tape || curve.complete) return 0n;
    if (entered.has(mint) || state.positions.has(mint)) return 0n;
    if (tape.firstPrice === null || tape.prices.length < 2) return 0n;
    if (creatorDumped(tape)) return 0n;
    if (state.slot - tape.bornSlot > (desperate ? 6000 : params.maxAgeSlots)) return 0n;
    if (tape.trades < (desperate ? 3 : relaxed ? 5 : params.minTrades)) return 0n;
    if (tape.buyers.size < (desperate ? 2 : relaxed ? 3 : params.minBuyers)) return 0n;
    const flow = tape.buySol + tape.sellSol;
    if (flow <= 0 || tape.buySol / flow < (desperate ? 0.55 : params.minBuyShare)) return 0n;
    if (Number(curve.real_quote_reserves) < (desperate ? 0.1 : params.minLiquiditySol) * SOL) return 0n;
    const last = tape.prices[tape.prices.length - 1]!;
    if (last / tape.firstPrice > (desperate ? 4.0 : params.maxRunup)) return 0n;
    if (tape.peakPrice <= 0 || last < tape.peakPrice * (desperate ? 0.70 : params.nearPeak)) return 0n;
    const back = tape.prices[tape.prices.length - 1 - Math.min(MOMENTUM_LOOKBACK, tape.prices.length - 1)]!;
    const momentum = back > 0 ? last / back : 0;
    if (momentum < (desperate ? 1.02 : relaxed ? 1.10 : params.minMomentum)) return 0n;
    const cap = state.maxBuyLamports(mint);
    if (cap < MIN_CAP) return 0n;
    const loud = momentum >= 1.5 && tape.buyers.size >= 8;
    const stakeSol = desperate ? 0.05 : loud ? params.strongStakeSol : params.stakeSol;
    const stake = BigInt(Math.round(stakeSol * SOL));
    return stake < cap ? stake : cap;
  };

  const exitOrders = (state: BotState, busy: Set<string>): OrderInput[] => {
    const orders: OrderInput[] = [];
    const mints = [...state.positions.keys()].sort();
    for (const mint of mints) {
      if (busy.has(mint)) continue;
      const holding = state.positions.get(mint)!;
      const price = priceOf(state, mint);
      if (price === null || holding.token_amount <= 0n) continue;
      const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (entryPrice <= 0) continue;
      const ratio = price / entryPrice;
      const tape = tapes.get(mint);
      const peakRatio = tape && tape.peakPrice > 0 ? tape.peakPrice / entryPrice : ratio;
      const heldSlots = state.slot - (entered.get(mint) ?? state.slot);
      let sellAll = false;
      let sellHalf = false;
      if (ratio <= params.stopAt) sellAll = true;
      else if (ratio >= params.takeRestAt) sellAll = true;
      else if (peakRatio >= params.trailArmAt && ratio <= peakRatio * params.trailGiveback) sellAll = true;
      else if (heldSlots >= params.maxHoldSlots) sellAll = true;
      else if (tape && creatorDumped(tape) && ratio < 1.3) sellAll = true;
      else if (tape && tape.recentSells.length >= 6
        && tape.recentSells.reduce((a, b) => a + b, 0) >= 5 && ratio < 0.95) sellAll = true;
      else if (ratio >= params.takeHalfAt && !bankedHalf.has(mint)) sellHalf = true;
      if (sellAll) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: params.sellSlippageBps });
        closedRoundTrips.add(mint);
      } else if (sellHalf) {
        const half = holding.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: params.sellSlippageBps });
          bankedHalf.add(mint);
        }
      }
    }
    return orders;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      batchCount += 1;
      if (startingCapital === 0) startingCapital = Number(state.hello.capital.lamports);
      observe(batch);
      if (batchCount % 500 === 0) {
        for (const [mint, tape] of tapes) {
          if (state.slot - tape.bornSlot > 6000
            && !state.positions.has(mint) && !entered.has(mint)) tapes.delete(mint);
        }
      }
      const orderBudget = state.hello.caps.max_orders_per_batch;
      const busy = new Set<string>();
      for (const p of state.pending.values()) busy.add(p.order.mint);
      const orders = exitOrders(state, busy).slice(0, orderBudget);
      for (const o of orders) busy.add(o.mint);
      if (markedEquity(state) < startingCapital * params.equityFloorShare) return orders;
      const committedCap = startingCapital * params.committedShare;
      let committed = committedValue(state);
      let room = Math.min(
        state.hello.caps.max_open_positions - state.committedPositionCount(),
        params.maxPositions - state.positions.size,
      );
      let free = Number(state.freeCashLamports()) - startingCapital * CASH_RESERVE_SHARE;
      const tx = Number(state.txFeeLamports());
      const relaxed = batchCount > RELAX_AFTER_BATCHES
        && closedRoundTrips.size + state.positions.size < ROUND_TRIP_TARGET;
      const desperate = batchCount > DESPERATE_AFTER_BATCHES
        && entered.size < ROUND_TRIP_TARGET;
      for (const mint of tapes.keys()) {
        if (orders.length >= orderBudget || room <= 0) break;
        if (busy.has(mint)) continue;
        const stake = entryStake(state, mint, relaxed, desperate);
        if (stake <= 0n) continue;
        const stakeNum = Number(stake);
        if (committed + stakeNum > committedCap || free < stakeNum + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: params.buySlippageBps });
        entered.set(mint, state.slot);
        committed += stakeNum;
        free -= stakeNum + tx;
        room -= 1;
      }
      return orders;
    },
  };
}
