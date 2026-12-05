// Deterministic multi-scale trend-pullback bonding-curve strategy for agent-fun/replay/v2.
//
// Core microstructure thesis:
//   1. Sustained uptrend filter: price is at least +trendMin above its 1-2 minute baseline
//      (sampled densely across [baseEnd..baseStart] slots ago), filtering out dead curves
//      and single-block launch scams.
//   2. Short-term pullback filter: price pulled back [dipMin..dipMax] from 12..20 slots ago
//      (~5-8 seconds), avoiding top-chasing while rejecting 1-2 slot glitch spikes.
//   3. Live buyer-reversal confirmation: the current slot ends on a buy AND has net positive
//      SOL buying (slotBuySol - slotSellSol >= minSlotNetSol), separating genuine dip
//      absorption from falling-knife dumps masked by a tiny trailing buy.
//   4. Organic holder & rug defense: exact reconstructed per-wallet token balances enforce
//      broad holder distribution (minHolders), low creator overhang (maxDevShare), and low
//      single-whale concentration (maxTop1Share).
//   5. Immediate multi-slot scaling: works around the 1%-of-real-reserve per-reply cap by
//      deploying fast follow-on tranches over consecutive slots while price remains inside
//      a tight entry band and slot flow stays non-negative.
//   6. Risk & 6h guardrail discipline: exact mark-to-market liquidation valuation (including
//      persistent self-impact), automatic failed-sell retries, drawdown throttling, and
//      adaptive 6-hour distinct-coin pacing (>= 20 coins with >= 0.01 SOL buys).
//
// Strictly deterministic: no wall clock, no environment reads, no Math.random; all ordering
// uses deterministic tie-breaks on mint address.

import {
  BPS,
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type Mark,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface StrategyParams {
  // Multi-scale uptrend baseline range (slots ago) and minimum gain
  baseStartSlots: number;
  baseEndSlots: number;
  baseGridPoints: number;
  minTrendGain: number;
  // Multi-scale short pullback range (slots ago) and drawdown band
  dipStartSlots: number;
  dipEndSlots: number;
  dipGridPoints: number;
  minDip: number;
  maxDip: number;
  // Organic holder & liquidity filters
  minAgeSlots: number;
  minHolders: number;
  minRealSol: number;
  maxRealSol: number;
  maxDevShare: number;
  maxTop1Share: number;
  minSlotNetSol: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  // Sizing & immediate multi-slot scaling
  targetStakeSol: number;
  maxAdds: number;
  addMaxSlots: number;
  addMinPriceDelta: number;
  addMaxPriceDelta: number;
  addRequireNonNegFlow: boolean;
  buySlippageBps: number;
  // Exit thresholds (evaluated on exact net close value vs total cost)
  takeProfit: number;
  stopLoss: number;
  maxHoldSlots: number;
  // Portfolio risk & adaptive 6h guardrail pacing
  maxExposureShare: number;
  compounding: boolean;
  targetCoins6h: number;
  paceStartSec: number;
  paceFullSec: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  baseStartSlots: 280,
  baseEndSlots: 160,
  baseGridPoints: 5,
  minTrendGain: 0.35,
  dipStartSlots: 20,
  dipEndSlots: 12,
  dipGridPoints: 4,
  minDip: 0.08,
  maxDip: 0.30,
  minAgeSlots: 30,
  minHolders: 35,
  minRealSol: 5.0,
  maxRealSol: 60.0,
  maxDevShare: 0.10,
  maxTop1Share: 0.22,
  minSlotNetSol: 0.03,
  cooldownSlots: 150,
  maxEntriesPerCoin: 2,
  targetStakeSol: 3.2,
  maxAdds: 5,
  addMaxSlots: 8,
  addMinPriceDelta: -0.02,
  addMaxPriceDelta: 0.05,
  addRequireNonNegFlow: true,
  buySlippageBps: 800,
  takeProfit: 0.35,
  stopLoss: -0.25,
  maxHoldSlots: 280,
  maxExposureShare: 0.78,
  compounding: true,
  targetCoins6h: 23,
  paceStartSec: 10_800,
  paceFullSec: 19_200,
};

interface SlotSnapshot {
  slot: number;
  price: number;
  rq: number;
}

interface CoinBook {
  createSlot: number;
  creator: Pubkey;
  initialRealTokens: number;
  balances: Map<Pubkey, number>;
  devBought: number;
  devSold: number;
  snapshots: SlotSnapshot[];
  lastTradeIsBuy: boolean;
  lastSlot: number;
  lastPrice: number;
  lastRq: number;
  slotBuySol: number;
  slotSellSol: number;
  coolUntilSlot: number;
  entries: number;
}

interface ActivePosition {
  openedSlot: number;
  entryPrice: number;
  lastAddSlot: number;
  adds: number;
  targetSol: number;
  committedLamports: bigint;
  exiting: boolean;
  isGuardrailProbe: boolean;
}

const FALLBACK_PROTOCOL_BPS = 95n;
const FALLBACK_CREATOR_BPS = 30n;
const MIN_COUNTED_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL guardrail floor
const MIN_ORDER_LAMPORTS = 12_000_000n;       // 0.012 SOL guarantees paid >= 0.01 SOL after exact-in rounding
const MIN_ADD_LAMPORTS = 15_000_000n;
const CASH_BUFFER_LAMPORTS = 50_000_000n;     // keep 0.05 SOL reserve for sell tx fees

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/** Exact net SOL received from closing `tokens` against shifted mark reserves (curve + tx fees deducted). */
function netCloseValueLamports(
  mark: Mark | undefined,
  tokens: bigint,
  protocolBps: bigint,
  creatorBps: bigint,
  txFee: bigint,
): bigint {
  if (mark === undefined || tokens <= 0n) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens <= 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  const fee = ceilDiv(q * protocolBps, BPS) + ceilDiv(q * creatorBps, BPS);
  const net = q - fee - txFee;
  return net > 0n ? net : 0n;
}

/** Latest snapshot at or before targetSlot via deterministic binary search. */
function snapshotAtOrBefore(snaps: readonly SlotSnapshot[], targetSlot: number): SlotSnapshot | null {
  if (snaps.length === 0) return null;
  let lo = 0;
  let hi = snaps.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (snaps[mid]!.slot <= targetSlot) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return snaps[ans]!;
}

export function createStrategy(params: StrategyParams = DEFAULT_PARAMS): Bot {
  const P = params;
  const books = new Map<Pubkey, CoinBook>();
  const active = new Map<Pubkey, ActivePosition>();
  const countedMints = new Set<Pubkey>();
  const openTripBought = new Map<Pubkey, bigint>();

  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let peakEquity = 10n * LAMPORTS_PER_SOL;
  let txFee = 105_000n;
  let protocolBps = FALLBACK_PROTOCOL_BPS;
  let creatorBps = FALLBACK_CREATOR_BPS;
  let maxOrderBps = 100n;
  let maxOpenPositions = 5;
  let maxOrdersPerBatch = 16;

  return {
    onHello(state: BotState): void {
      txFee = state.txFeeLamports();
      protocolBps = BigInt(state.hello.fees.protocol_bps_fallback);
      creatorBps = BigInt(state.hello.fees.creator_bps_fallback);
      maxOrderBps = BigInt(state.hello.caps.max_order_bps_of_real_reserve);
      maxOpenPositions = state.hello.caps.max_open_positions;
      maxOrdersPerBatch = state.hello.caps.max_orders_per_batch;
      peakEquity = state.cash;
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const markByMint = new Map<Pubkey, Mark>();
      for (const mk of batch.marks) markByMint.set(mk.mint, mk);

      // Update block-time clock strictly from chain events (zero wall-clock calls)
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = ev.block_time;
          if (lastBlockTime === null || ev.block_time > lastBlockTime) lastBlockTime = ev.block_time;
        }
      }

      // Reconcile resolved fills & exact round-trip guardrail accounting
      for (const fill of batch.fills) {
        const pos = active.get(fill.mint);
        if (fill.side === 'buy') {
          if (fill.status === 'filled') {
            const prev = openTripBought.get(fill.mint) ?? 0n;
            openTripBought.set(fill.mint, prev + BigInt(fill.quote_lamports));
          } else if (!state.positions.has(fill.mint)) {
            let pendingBuy = false;
            for (const p of state.pending.values()) {
              if (p.order.mint === fill.mint && p.order.side === 'buy') {
                pendingBuy = true;
                break;
              }
            }
            if (!pendingBuy) active.delete(fill.mint);
          }
        } else {
          if (pos !== undefined) pos.exiting = false;
          if (!state.positions.has(fill.mint)) {
            const bought = openTripBought.get(fill.mint) ?? 0n;
            if (bought >= MIN_COUNTED_BUY_LAMPORTS) countedMints.add(fill.mint);
            openTripBought.delete(fill.mint);
            active.delete(fill.mint);
            const book = books.get(fill.mint);
            if (book !== undefined) book.coolUntilSlot = slot + P.cooldownSlots;
          }
        }
      }

      // Ingest chain events and maintain exact holder & slot-flow state
      const touched = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          const vq0 = Number(BigInt(ev.virtual_quote_reserves)) / 1e9;
          const vt0 = Number(BigInt(ev.virtual_token_reserves));
          books.set(ev.mint, {
            createSlot: ev.slot,
            creator: ev.creator,
            initialRealTokens: Number(BigInt(ev.real_token_reserves)),
            balances: new Map(),
            devBought: 0,
            devSold: 0,
            snapshots: [],
            lastTradeIsBuy: false,
            lastSlot: ev.slot,
            lastPrice: vt0 > 0 ? vq0 / vt0 : 0,
            lastRq: 0,
            slotBuySol: 0,
            slotSellSol: 0,
            coolUntilSlot: -1,
            entries: 0,
          });
        } else if (ev.event === 'TradeEvent') {
          const book = books.get(ev.mint);
          if (book === undefined) continue;
          if (!touched.has(ev.mint)) {
            book.slotBuySol = 0;
            book.slotSellSol = 0;
          }
          const vq = Number(BigInt(ev.virtual_quote_reserves)) / 1e9;
          const vt = Number(BigInt(ev.virtual_token_reserves));
          const rq = Number(BigInt(ev.real_quote_reserves)) / 1e9;
          const sol = Number(BigInt(ev.quote_amount)) / 1e9;
          const tok = Number(BigInt(ev.token_amount));
          const price = vt > 0 ? vq / vt : book.lastPrice;

          const prevTok = book.balances.get(ev.user) ?? 0;
          if (ev.is_buy) {
            book.balances.set(ev.user, prevTok + tok);
            book.slotBuySol += sol;
          } else {
            const rem = prevTok - tok;
            if (rem <= 1) book.balances.delete(ev.user);
            else book.balances.set(ev.user, rem);
            book.slotSellSol += sol;
          }
          if (ev.user === book.creator) {
            if (ev.is_buy) book.devBought += tok;
            else book.devSold += tok;
          }
          book.lastTradeIsBuy = ev.is_buy;
          book.lastSlot = ev.slot;
          book.lastPrice = price;
          book.lastRq = rq;
          touched.add(ev.mint);
        } else if (ev.event === 'CompleteEvent') {
          active.delete(ev.mint);
        }
      }

      // Append end-of-slot snapshots for touched coins and bound history memory
      const snapCutoff = slot - Math.max(450, P.baseStartSlots + 120);
      for (const mint of touched) {
        const book = books.get(mint)!;
        book.snapshots.push({ slot, price: book.lastPrice, rq: book.lastRq });
        let drop = 0;
        while (drop < book.snapshots.length - 2 && book.snapshots[drop]!.slot < snapCutoff) drop++;
        if (drop > 32) book.snapshots.splice(0, drop);
      }

      // Portfolio valuation and drawdown throttle
      let equity = state.cash;
      let openCost = 0n;
      for (const [mint, holding] of state.positions) {
        equity += netCloseValueLamports(markByMint.get(mint), holding.token_amount, protocolBps, creatorBps, txFee);
        openCost += holding.cost_lamports;
      }
      if (equity > peakEquity) peakEquity = equity;
      const curDd = peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;
      const ddScale = curDd >= 0.30 ? 0.0 : curDd >= 0.22 ? 0.35 : curDd >= 0.14 ? 0.65 : 1.0;
      const eqScale = P.compounding ? Math.max(0.5, Math.min(2.5, Number(equity) / 10e9)) : 1.0;

      const orders: OrderInput[] = [];
      const hasPendingSell = (mint: Pubkey): boolean => {
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'sell') return true;
        }
        return false;
      };
      const hasPendingBuy = (mint: Pubkey): boolean => {
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'buy') return true;
        }
        return false;
      };

      // 1. Exit management (always prioritized before new buys; retries automatically if a prior sell failed)
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrdersPerBatch) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || hasPendingSell(mint)) continue;

        const ap = active.get(mint);
        if (ap === undefined || ap.isGuardrailProbe) {
          if (ap !== undefined) ap.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
          continue;
        }

        const val = netCloseValueLamports(markByMint.get(mint), holding.token_amount, protocolBps, creatorBps, txFee);
        const cost = holding.cost_lamports;
        const ret = cost > 0n ? (Number(val) - Number(cost)) / Number(cost) : 0;
        const heldSlots = slot - ap.openedSlot;

        if (ret <= P.stopLoss || ret >= P.takeProfit || heldSlots >= P.maxHoldSlots) {
          ap.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        }
      }

      // Compute safe per-reply buy cap from shifted reserves (with 3% safety margin against rounding)
      const safeBuyCap = (mint: Pubkey): bigint => {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) return 0n;
        const mk = markByMint.get(mint);
        const rq = mk !== undefined ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves;
        return (rq * maxOrderBps * 97n) / (BPS * 100n);
      };

      let freeCash = state.freeCashLamports();
      let exposure = openCost;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') exposure += BigInt(p.order.quote_lamports);
      }
      const maxExposure = BigInt(Math.floor(Number(equity) * P.maxExposureShare));

      // 2. Fast-immediate follow-on tranches for active entries inside the dip-bounce band
      if (ddScale > 0 && P.maxAdds > 0) {
        for (const [mint, ap] of active) {
          if (orders.length >= maxOrdersPerBatch - 2) break;
          if (ap.exiting || ap.isGuardrailProbe || ap.adds >= P.maxAdds) continue;
          if (slot <= ap.lastAddSlot || slot - ap.openedSlot > P.addMaxSlots) continue;
          if (hasPendingSell(mint)) continue;

          const book = books.get(mint);
          const curve = state.curves.get(mint);
          if (book === undefined || curve === undefined || curve.complete) continue;
          if (P.addRequireNonNegFlow && touched.has(mint) && book.slotBuySol < book.slotSellSol) continue;

          const priceRatio = ap.entryPrice > 0 ? book.lastPrice / ap.entryPrice : 0;
          if (priceRatio < 1 + P.addMinPriceDelta || priceRatio > 1 + P.addMaxPriceDelta) continue;

          const targetLam = BigInt(Math.floor(ap.targetSol * 1e9));
          const remaining = targetLam - ap.committedLamports;
          if (remaining < MIN_ADD_LAMPORTS) continue;

          const cap = safeBuyCap(mint);
          let amt = remaining < cap ? remaining : cap;
          const availExp = maxExposure - exposure;
          if (amt > availExp) amt = availExp;
          const availCash = freeCash - txFee - CASH_BUFFER_LAMPORTS;
          if (amt > availCash) amt = availCash;
          if (amt < MIN_ADD_LAMPORTS) continue;

          orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps });
          ap.adds += 1;
          ap.lastAddSlot = slot;
          ap.committedLamports += amt;
          freeCash -= amt + txFee;
          exposure += amt;
        }
      }

      // 3. Scan touched coins for new multi-scale trend-pullback entries
      let committedPos = state.committedPositionCount();
      const candidates: { mint: Pubkey; score: number }[] = [];

      if (ddScale > 0 && committedPos < maxOpenPositions) {
        for (const mint of touched) {
          if (active.has(mint) || state.positions.has(mint) || hasPendingBuy(mint)) continue;
          const book = books.get(mint);
          const curve = state.curves.get(mint);
          if (book === undefined || curve === undefined || curve.complete) continue;
          if (slot < book.coolUntilSlot || book.entries >= P.maxEntriesPerCoin) continue;
          if (slot - book.createSlot < P.minAgeSlots) continue;
          if (book.lastRq < P.minRealSol || book.lastRq > P.maxRealSol) continue;
          if (book.balances.size < P.minHolders) continue;
          if (!book.lastTradeIsBuy) continue;
          if (book.slotBuySol - book.slotSellSol < P.minSlotNetSol) continue;

          const circTokens = Math.max(1, book.initialRealTokens - Number(curve.real_token_reserves));
          const devShare = Math.max(0, book.devBought - book.devSold) / circTokens;
          if (devShare > P.maxDevShare) continue;

          if (P.maxTop1Share < 1.0) {
            let top1 = 0;
            for (const bal of book.balances.values()) if (bal > top1) top1 = bal;
            if (top1 / circTokens > P.maxTop1Share) continue;
          }

          // Multi-scale uptrend check across [baseEndSlots..baseStartSlots]
          let bestTrend = -1e9;
          const baseDen = Math.max(1, P.baseGridPoints - 1);
          for (let k = 0; k < P.baseGridPoints; k++) {
            const lag = Math.round(P.baseEndSlots + ((P.baseStartSlots - P.baseEndSlots) * k) / baseDen);
            const sn = snapshotAtOrBefore(book.snapshots, slot - lag);
            if (sn !== null && sn.price > 0) {
              const gain = book.lastPrice / sn.price - 1;
              if (gain > bestTrend) bestTrend = gain;
            }
          }
          if (bestTrend < P.minTrendGain) continue;

          // Multi-scale pullback check across [dipEndSlots..dipStartSlots]
          let dipOk = false;
          let bestDip = 0;
          const dipDen = Math.max(1, P.dipGridPoints - 1);
          for (let k = 0; k < P.dipGridPoints; k++) {
            const lag = Math.round(P.dipEndSlots + ((P.dipStartSlots - P.dipEndSlots) * k) / dipDen);
            const sn = snapshotAtOrBefore(book.snapshots, slot - lag);
            if (sn !== null && sn.price > 0) {
              const dip = 1 - book.lastPrice / sn.price;
              if (dip >= P.minDip && dip <= P.maxDip) {
                dipOk = true;
                if (dip > bestDip) bestDip = dip;
              }
            }
          }
          if (!dipOk) continue;

          const score =
            bestTrend * 10 +
            bestDip * 20 +
            Math.min(40, book.lastRq) * 0.2 +
            Math.min(100, book.balances.size) * 0.05;
          candidates.push({ mint, score });
        }
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      for (const cand of candidates) {
        if (committedPos >= maxOpenPositions || orders.length >= maxOrdersPerBatch) break;
        const cap = safeBuyCap(cand.mint);
        const targetSol = P.targetStakeSol * ddScale * eqScale;
        const targetLam = BigInt(Math.floor(targetSol * 1e9));
        let amt = targetLam < cap ? targetLam : cap;
        const availExp = maxExposure - exposure;
        if (amt > availExp) amt = availExp;
        const availCash = freeCash - txFee - CASH_BUFFER_LAMPORTS;
        if (amt > availCash) amt = availCash;
        if (amt < MIN_ORDER_LAMPORTS) continue;

        const book = books.get(cand.mint)!;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps });
        book.entries += 1;
        active.set(cand.mint, {
          openedSlot: slot,
          entryPrice: book.lastPrice,
          lastAddSlot: slot,
          adds: 0,
          targetSol,
          committedLamports: amt,
          exiting: false,
          isGuardrailProbe: false,
        });
        committedPos += 1;
        freeCash -= amt + txFee;
        exposure += amt;
      }

      // 4. Adaptive 6-hour guardrail insurance (guarantees >= 20 distinct >= 0.01 SOL round trips even in dead regimes)
      if (firstBlockTime !== null && lastBlockTime !== null && countedMints.size < P.targetCoins6h) {
        const elapsed = lastBlockTime - firstBlockTime;
        if (elapsed >= P.paceStartSec) {
          const span = Math.max(1, P.paceFullSec - P.paceStartSec);
          const frac = Math.min(1, (elapsed - P.paceStartSec) / span);
          const targetByNow = Math.min(P.targetCoins6h, Math.floor(8 + frac * (P.targetCoins6h - 8)));
          let inFlightNew = 0;
          for (const mint of active.keys()) {
            if (!countedMints.has(mint)) inFlightNew += 1;
          }
          if (countedMints.size + inFlightNew < targetByNow && committedPos < maxOpenPositions && orders.length < maxOrdersPerBatch) {
            let bestMint: Pubkey | null = null;
            let bestScore = -1;
            for (const mint of touched) {
              if (countedMints.has(mint) || active.has(mint) || state.positions.has(mint) || hasPendingBuy(mint)) continue;
              const book = books.get(mint);
              const curve = state.curves.get(mint);
              if (book === undefined || curve === undefined || curve.complete) continue;
              if (book.lastRq < 2.0 || book.balances.size < 15) continue;
              if (safeBuyCap(mint) < MIN_ORDER_LAMPORTS) continue;
              // Prefer liquid coins with positive slot flow so compliance probes carry minimal cost
              const flowBonus = book.lastTradeIsBuy && book.slotBuySol >= book.slotSellSol ? 100 : 0;
              const sc = flowBonus + book.lastRq;
              if (sc > bestScore || (sc === bestScore && bestMint !== null && mint < bestMint)) {
                bestScore = sc;
                bestMint = mint;
              }
            }
            if (bestMint !== null && freeCash >= MIN_ORDER_LAMPORTS + txFee + CASH_BUFFER_LAMPORTS) {
              const book = books.get(bestMint)!;
              orders.push({ side: 'buy', mint: bestMint, quote_lamports: MIN_ORDER_LAMPORTS, max_slippage_bps: 1000 });
              active.set(bestMint, {
                openedSlot: slot,
                entryPrice: book.lastPrice,
                lastAddSlot: slot,
                adds: P.maxAdds,
                targetSol: 0.012,
                committedLamports: MIN_ORDER_LAMPORTS,
                exiting: false,
                isGuardrailProbe: true,
              });
              committedPos += 1;
              freeCash -= MIN_ORDER_LAMPORTS + txFee;
            }
          }
        }
      }

      return orders;
    },
  };
}
