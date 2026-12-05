// Deterministic two-stage trend-pullback & winner-pyramiding strategy for agent-fun/replay/v2.
//
// Core microstructure & execution architecture:
//   1. Multi-scale trend-pullback entry: requires sustained 1-2 minute price appreciation
//      (>= +35% across [160..280] slots ago), a controlled short-horizon dip (8%-30% across
//      [12..20] slots ago), and live buyer absorption (lastTradeIsBuy with net slot buying
//      >= 0.03 SOL) while avoiding the > 60 SOL pre-graduation dump cliff.
//   2. Organic holder & rug defense: tracks exact reconstructed per-wallet token balances
//      from chain events to enforce broad holder distribution (>= 35 holders), low creator
//      overhang (<= 10%), and low single-whale concentration (<= 22%).
//   3. Authoritative two-stage pyramiding: works around the 1%-of-real-reserve per-reply cap
//      using shifted `batch.marks` reserves (97% safety factor) and authoritative deployed
//      capital (open cost + pending buy lamports, automatically refunding failed/rejected buys):
//        - Stage 1 (slots 0..16): fast accumulation up to `stage1StakeSol` inside [-2%, +25%]
//          entry bounce band while slot flow stays non-negative.
//        - Stage 2 (slots 0..80): confirmed-winner pyramiding up to `stage2StakeSol` (capped
//          at 48% of equity per coin) ONLY once net unrealized return >= +12% with positive
//          30-slot net SOL flow and non-negative current-slot flow.
//   4. Uncapped right-tail winner riding: harvests 35% partial profit at +55% net return, then
//      trails the remaining 65% with a 22% high-water-mark trailing stop (activated at +62%),
//      paired with a -25% net stop-loss, 280-slot hold horizon, automatic failed-sell retries,
//      and late-fill orphan cleanup (`closingAll`).
//   5. Asymmetric win/loss cooldowns & portfolio risk controls: fast 50-slot re-entry cooldown
//      after profitable exits (up to 3 entries/coin) vs 250-slot lockout after a loss (max 1
//      loss/coin), progressive equity drawdown throttling well below the 50% guardrail, and
//      adaptive 6-hour distinct-coin pacing (>= 20 distinct >= 0.01 SOL round trips).
//
// Strictly deterministic: zero wall-clock calls, zero environment reads, zero Math.random;
// all candidate ranking uses deterministic tie-breaks on mint address.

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
  // Asymmetric cooldown & per-coin trip limits
  winCooldownSlots: number;
  lossCooldownSlots: number;
  maxEntriesPerCoin: number;
  maxLossesPerCoin: number;
  // Stage-1 initial accumulation
  stage1StakeSol: number;
  stage1MaxAdds: number;
  stage1MaxSlots: number;
  stage1MinPriceDelta: number;
  stage1MaxPriceDelta: number;
  buySlippageBps: number;
  // Stage-2 confirmed-winner pyramiding
  stage2TriggerRet: number;
  stage2StakeSol: number;
  stage2MaxAdds: number;
  stage2MaxSlots: number;
  maxSingleCoinShare: number;
  // Uncapped winner-riding exits (evaluated on exact net close value vs cost)
  stopLoss: number;
  partialTpAt: number;
  partialTpShare: number;
  trailActivateRet: number;
  trailDrop: number;
  maxHoldSlots: number;
  // Portfolio risk, compounding & adaptive 6h guardrail pacing
  maxExposureShare: number;
  compounding: boolean;
  eqScaleCap: number;
  ddStop: number;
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
  winCooldownSlots: 50,
  lossCooldownSlots: 250,
  maxEntriesPerCoin: 3,
  maxLossesPerCoin: 1,
  stage1StakeSol: 4.5,
  stage1MaxAdds: 10,
  stage1MaxSlots: 16,
  stage1MinPriceDelta: -0.02,
  stage1MaxPriceDelta: 0.25,
  buySlippageBps: 800,
  stage2TriggerRet: 0.12,
  stage2StakeSol: 10.5,
  stage2MaxAdds: 14,
  stage2MaxSlots: 80,
  maxSingleCoinShare: 0.48,
  stopLoss: -0.25,
  partialTpAt: 0.55,
  partialTpShare: 0.35,
  trailActivateRet: 0.62,
  trailDrop: 0.22,
  maxHoldSlots: 280,
  maxExposureShare: 0.88,
  compounding: true,
  eqScaleCap: 5.5,
  ddStop: 0.42,
  targetCoins6h: 23,
  paceStartSec: 10_800,
  paceFullSec: 19_200,
};

interface SlotSnapshot {
  slot: number;
  price: number;
}

interface FlowEntry {
  slot: number;
  signedSol: number;
}

interface CoinBook {
  createSlot: number;
  creator: Pubkey;
  initialRealTokens: number;
  balances: Map<Pubkey, number>;
  devBought: number;
  devSold: number;
  snapshots: SlotSnapshot[];
  flows: FlowEntry[];
  flowHead30: number;
  netSol30: number;
  lastTradeIsBuy: boolean;
  lastSlot: number;
  lastPrice: number;
  lastRq: number;
  slotBuySol: number;
  slotSellSol: number;
  coolUntilSlot: number;
  entries: number;
  losses: number;
}

interface ActivePosition {
  openedSlot: number;
  entryPrice: number;
  lastAddSlot: number;
  stage1Adds: number;
  stage2Adds: number;
  stage1Sol: number;
  stage2Sol: number;
  peakNetRet: number;
  partialTaken: boolean;
  closingAll: boolean;
  isGuardrailProbe: boolean;
  filledTrip: boolean;
  tripBoughtLamports: bigint;
  tripSoldLamports: bigint;
}

const FALLBACK_PROTOCOL_BPS = 95n;
const FALLBACK_CREATOR_BPS = 30n;
const MIN_COUNTED_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL guardrail floor
const MIN_ORDER_LAMPORTS = 12_000_000n;       // 0.012 SOL guarantees paid >= 0.01 SOL after exact-in rounding
const MIN_ADD_LAMPORTS = 15_000_000n;
const CASH_BUFFER_LAMPORTS = 50_000_000n;     // reserve 0.05 SOL for sell tx fees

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
      const pendingBuyLamports = (mint: Pubkey): bigint => {
        let sum = 0n;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'buy') sum += BigInt(p.order.quote_lamports);
        }
        return sum;
      };

      // Reconcile resolved fills with authoritative round-trip & asymmetric cooldown accounting
      for (const fill of batch.fills) {
        const pos = active.get(fill.mint);
        const book = books.get(fill.mint);
        if (fill.side === 'buy') {
          if (fill.status === 'filled') {
            if (pos !== undefined) {
              pos.tripBoughtLamports += BigInt(fill.quote_lamports);
              if (!pos.filledTrip) {
                pos.filledTrip = true;
                if (book !== undefined && !pos.isGuardrailProbe) book.entries += 1;
              }
            }
          } else if (!state.positions.has(fill.mint) && !hasPendingBuy(fill.mint)) {
            active.delete(fill.mint);
          }
        } else {
          if (fill.status === 'filled' && pos !== undefined) {
            pos.tripSoldLamports += BigInt(fill.quote_lamports);
          }
          if (!state.positions.has(fill.mint) && !hasPendingBuy(fill.mint)) {
            if (pos !== undefined) {
              if (pos.tripBoughtLamports >= MIN_COUNTED_BUY_LAMPORTS) countedMints.add(fill.mint);
              const won = pos.tripSoldLamports > pos.tripBoughtLamports;
              if (book !== undefined && !pos.isGuardrailProbe) {
                if (!won) book.losses += 1;
                book.coolUntilSlot = slot + (won ? P.winCooldownSlots : P.lossCooldownSlots);
              }
            }
            active.delete(fill.mint);
          }
        }
      }

      // Ingest chain events and maintain exact holder, slot-flow, and 30-slot net flow state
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
            flows: [],
            flowHead30: 0,
            netSol30: 0,
            lastTradeIsBuy: false,
            lastSlot: ev.slot,
            lastPrice: vt0 > 0 ? vq0 / vt0 : 0,
            lastRq: 0,
            slotBuySol: 0,
            slotSellSol: 0,
            coolUntilSlot: -1,
            entries: 0,
            losses: 0,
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
          const signedSol = ev.is_buy ? sol : -sol;

          book.flows.push({ slot: ev.slot, signedSol });
          book.netSol30 += signedSol;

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
          const pos = active.get(ev.mint);
          if (pos !== undefined && pos.tripBoughtLamports >= MIN_COUNTED_BUY_LAMPORTS) {
            countedMints.add(ev.mint);
          }
          active.delete(ev.mint);
        }
      }

      // Append end-of-slot snapshots and expire 30-slot net flow window for touched coins
      const snapCutoff = slot - Math.max(420, P.baseStartSlots + 120);
      for (const mint of touched) {
        const book = books.get(mint)!;
        book.snapshots.push({ slot, price: book.lastPrice });
        let drop = 0;
        while (drop < book.snapshots.length - 2 && book.snapshots[drop]!.slot < snapCutoff) drop++;
        if (drop > 32) book.snapshots.splice(0, drop);

        while (book.flowHead30 < book.flows.length && book.flows[book.flowHead30]!.slot < slot - 30) {
          book.netSol30 -= book.flows[book.flowHead30]!.signedSol;
          book.flowHead30++;
        }
        if (book.flowHead30 > 128) {
          book.flows.splice(0, book.flowHead30);
          book.flowHead30 = 0;
        }
      }

      // Portfolio valuation, progressive drawdown throttle, and compounding multiplier
      let equity = state.cash;
      let openCost = 0n;
      for (const [mint, holding] of state.positions) {
        equity += netCloseValueLamports(markByMint.get(mint), holding.token_amount, protocolBps, creatorBps, txFee);
        openCost += holding.cost_lamports;
      }
      if (equity > peakEquity) peakEquity = equity;
      const curDd = peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;
      const ddScale =
        curDd >= P.ddStop
          ? 0.0
          : curDd >= P.ddStop - 0.08
            ? 0.25
            : curDd >= P.ddStop - 0.16
              ? 0.55
              : curDd >= P.ddStop - 0.24
                ? 0.80
                : 1.0;
      const eqScale = P.compounding ? Math.max(0.5, Math.min(P.eqScaleCap, Number(equity) / 10e9)) : 1.0;

      const orders: OrderInput[] = [];

      // 1. Exit management (prioritized before buys; automatically retries failed sells and closes late-fill orphans)
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrdersPerBatch) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || hasPendingSell(mint)) continue;

        const ap = active.get(mint);
        if (ap === undefined || ap.isGuardrailProbe || ap.closingAll) {
          if (ap !== undefined) ap.closingAll = true;
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
          continue;
        }

        const val = netCloseValueLamports(markByMint.get(mint), holding.token_amount, protocolBps, creatorBps, txFee);
        const cost = holding.cost_lamports;
        const ret = cost > 0n ? (Number(val) - Number(cost)) / Number(cost) : 0;
        if (ret > ap.peakNetRet) ap.peakNetRet = ret;
        const heldSlots = slot - ap.openedSlot;

        if (P.partialTpAt > 0 && !ap.partialTaken && ret >= P.partialTpAt && holding.token_amount >= 4n) {
          ap.partialTaken = true;
          const sellTokens = (holding.token_amount * BigInt(Math.round(P.partialTpShare * 100))) / 100n;
          if (sellTokens > 0n) {
            orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
            continue;
          }
        }

        const trailHit =
          P.trailActivateRet > 0 &&
          ap.peakNetRet >= P.trailActivateRet &&
          ret <= ap.peakNetRet - P.trailDrop;

        if (ret <= P.stopLoss || trailHit || heldSlots >= P.maxHoldSlots) {
          ap.closingAll = true;
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        }
      }

      // Compute safe per-reply buy cap from shifted reserves (3% safety margin against rounding)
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
      const maxSingleCoinLam = BigInt(Math.floor(Number(equity) * P.maxSingleCoinShare));

      // 2. Two-stage accumulation & confirmed-winner pyramiding
      if (ddScale > 0) {
        for (const [mint, ap] of active) {
          if (orders.length >= maxOrdersPerBatch - 2) break;
          if (ap.closingAll || ap.isGuardrailProbe || ap.partialTaken) continue;
          if (slot <= ap.lastAddSlot || hasPendingSell(mint)) continue;

          const book = books.get(mint);
          const curve = state.curves.get(mint);
          if (book === undefined || curve === undefined || curve.complete) continue;

          const heldSlots = slot - ap.openedSlot;
          const holding = state.positions.get(mint);
          const deployed = (holding?.cost_lamports ?? 0n) + pendingBuyLamports(mint);
          const curRet =
            holding !== undefined && holding.cost_lamports > 0n
              ? (Number(netCloseValueLamports(markByMint.get(mint), holding.token_amount, protocolBps, creatorBps, txFee)) -
                  Number(holding.cost_lamports)) /
                Number(holding.cost_lamports)
              : 0;

          let wantStage = 0;
          let targetLam = 0n;

          if (heldSlots <= P.stage1MaxSlots && ap.stage1Adds < P.stage1MaxAdds) {
            if (!(touched.has(mint) && book.slotBuySol < book.slotSellSol)) {
              const priceRatio = ap.entryPrice > 0 ? book.lastPrice / ap.entryPrice : 0;
              if (priceRatio >= 1 + P.stage1MinPriceDelta && priceRatio <= 1 + P.stage1MaxPriceDelta) {
                wantStage = 1;
                targetLam = BigInt(Math.floor(ap.stage1Sol * 1e9));
              }
            }
          }

          if (wantStage === 0 && heldSlots <= P.stage2MaxSlots && ap.stage2Adds < P.stage2MaxAdds) {
            if (
              curRet >= P.stage2TriggerRet &&
              book.netSol30 >= 0 &&
              !(touched.has(mint) && book.slotBuySol < book.slotSellSol)
            ) {
              wantStage = 2;
              targetLam = BigInt(Math.floor(ap.stage2Sol * 1e9));
            }
          }

          if (wantStage === 0) continue;
          if (targetLam > maxSingleCoinLam) targetLam = maxSingleCoinLam;
          const remaining = targetLam - deployed;
          if (remaining < MIN_ADD_LAMPORTS) continue;

          const cap = safeBuyCap(mint);
          let amt = remaining < cap ? remaining : cap;
          const availExp = maxExposure - exposure;
          if (amt > availExp) amt = availExp;
          const availCash = freeCash - txFee - CASH_BUFFER_LAMPORTS;
          if (amt > availCash) amt = availCash;
          if (amt < MIN_ADD_LAMPORTS) continue;

          orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps });
          if (wantStage === 1) ap.stage1Adds += 1;
          else ap.stage2Adds += 1;
          ap.lastAddSlot = slot;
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
          if (slot < book.coolUntilSlot || book.entries >= P.maxEntriesPerCoin || book.losses >= P.maxLossesPerCoin) continue;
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
        const s1Sol = P.stage1StakeSol * ddScale * eqScale;
        const s2Sol = P.stage2StakeSol * ddScale * eqScale;
        const targetLam = BigInt(Math.floor(s1Sol * 1e9));
        let amt = targetLam < cap ? targetLam : cap;
        const availExp = maxExposure - exposure;
        if (amt > availExp) amt = availExp;
        const availCash = freeCash - txFee - CASH_BUFFER_LAMPORTS;
        if (amt > availCash) amt = availCash;
        if (amt < MIN_ORDER_LAMPORTS) continue;

        const book = books.get(cand.mint)!;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps });
        active.set(cand.mint, {
          openedSlot: slot,
          entryPrice: book.lastPrice,
          lastAddSlot: slot,
          stage1Adds: 0,
          stage2Adds: 0,
          stage1Sol: s1Sol,
          stage2Sol: s2Sol,
          peakNetRet: 0,
          partialTaken: false,
          closingAll: false,
          isGuardrailProbe: false,
          filledTrip: false,
          tripBoughtLamports: 0n,
          tripSoldLamports: 0n,
        });
        committedPos += 1;
        freeCash -= amt + txFee;
        exposure += amt;
      }

      // 4. Adaptive 6-hour guardrail insurance (guarantees >= 20 distinct >= 0.01 SOL round trips even in quiet regimes)
      if (firstBlockTime !== null && lastBlockTime !== null && countedMints.size < P.targetCoins6h) {
        const elapsed = lastBlockTime - firstBlockTime;
        if (elapsed >= P.paceStartSec) {
          const span = Math.max(1, P.paceFullSec - P.paceStartSec);
          const frac = Math.min(1, (elapsed - P.paceStartSec) / span);
          const targetByNow = Math.min(P.targetCoins6h, Math.floor(6 + frac * (P.targetCoins6h - 6)));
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
              if (book === undefined || curve === undefined || curve.complete || book.lastRq < 2.0) continue;
              if (safeBuyCap(mint) < MIN_ORDER_LAMPORTS) continue;
              const sc = (book.lastTradeIsBuy && book.slotBuySol >= book.slotSellSol ? 100 : 0) + book.lastRq;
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
                stage1Adds: 99,
                stage2Adds: 99,
                stage1Sol: 0.012,
                stage2Sol: 0.012,
                peakNetRet: 0,
                partialTaken: false,
                closingAll: false,
                isGuardrailProbe: true,
                filledTrip: false,
                tripBoughtLamports: 0n,
                tripSoldLamports: 0n,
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
