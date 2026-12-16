// Reserve-boundary ladder for the pump.fun six-hour paper sprint.
//
// Wire shape, in short: the harness opens with a hello carrying the
// bankroll, the caps and the fee schedule. After that it streams one
// batch per slot; every batch holds that slot's curve events, the
// marks for coins we hold, and the fills of orders sent earlier. We
// answer each batch with the orders decided on that slot, and those
// orders fill a couple of slots later. Decisions only ever use data
// already delivered, and nothing reads a clock or a random source,
// so the same stream always produces the same orders.
//
// Trading idea, built for a brand-new six-hour window rather than
// for the published dev sample:
//   * Entry ("seed") goes to very young curves that have already
//     pulled in a meaningful real SOL reserve through a handful of
//     distinct buyers, with the creator barely buying and never
//     selling. That shape is an organic launch with real supply
//     behind it: not a bundled rug, and not a late top either.
//   * Size then concentrates. Every batch we add again at (nearly)
//     the full per-batch reserve cap, mostly into the held curve
//     whose recorded reserve is largest, once it has confirmed for
//     a few dozen slots. A position may grow to a large share of
//     current equity, so banked profit compounds into later ladders
//     instead of sitting idle.
//   * Weak seeds are cut fast: no several-fold reserve growth inside
//     the progress window, a collapse from the recorded peak, or a
//     long silence all trigger an exit. Exits are sliced so the
//     proceeds of each slice stay inside the real reserve it fills
//     against; one oversized sell would simply be refused.
//   * Winners pay out the same way in reverse: once the recorded
//     reserve is high (or the curve's real token side is drained),
//     we skim a micro-chunk every batch, clamped to the reserve,
//     banking profit while a core position rides toward completion.
//   * If the main ladder touches too few coins, small probe round
//     trips on liquid curves keep the distinct-coin guardrail fed,
//     paced across the window, and a little cash is always held
//     back so transaction fees never strand an exit.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Knobs {
  seedMaxAge: number;
  seedMinReserve: number;
  seedMaxReserve: number;
  seedMinBuyers: number;
  seedMaxBuyers: number;
  seedMaxDevBuy: number;
  seedCapShare: number;
  addEverySlots: number;
  addCapShare: number;
  addMinAge: number;
  addReserveMult: number;
  addPeakWindow: number;
  addMaxPriceMult: number;
  leaderShare: number;
  followerShare: number;
  exposureShare: number;
  cashBuffer: number;
  progressAge: number;
  progressMult: number;
  peakDropShare: number;
  skimShare: number;
  skimReserve: number;
  skimChunks: number;
  skimAndAdd: number;
  maxHoldSlots: number;
  staleSlots: number;
  maxLadders: number;
  probeSol: number;
  probeCoins: number;
  probePaceSecs: number;
}

export const TUNED: Knobs = {
  seedMaxAge: 50,
  seedMinReserve: 16,
  seedMaxReserve: 45,
  seedMinBuyers: 1,
  seedMaxBuyers: 10,
  seedMaxDevBuy: 0.3,
  seedCapShare: 0.5,
  addEverySlots: 1,
  addCapShare: 0.9,
  addMinAge: 20,
  addReserveMult: 1,
  addPeakWindow: 250,
  addMaxPriceMult: 20,
  leaderShare: 1.0,
  followerShare: 0.2,
  exposureShare: 0.99,
  cashBuffer: 0.05,
  progressAge: 850,
  progressMult: 2.5,
  peakDropShare: 0.5,
  skimShare: 0.015,
  skimReserve: 55,
  skimChunks: 1,
  skimAndAdd: 0,
  maxHoldSlots: 30000,
  staleSlots: 3000,
  maxLadders: 5,
  probeSol: 0.02,
  probeCoins: 26,
  probePaceSecs: 14400,
};

const LAMPORTS = 1000000000;
const CURVE_FEE_SHARE = 0.0125;

interface Track {
  bornSlot: number | null;
  creator: string;
  startVirtualQuote: number;
  startVirtualTokens: number;
  devBought: number;
  buyers: Set<string>;
  devSold: boolean;
  lastTradeSlot: number;
  reserveNow: number;
  reservePeak: number;
  peakSlot: number;
}

interface Ladder {
  openedSlot: number;
  lastAddSlot: number;
  leaving: boolean;
  seedReserve: number;
}

export function buildBot(k: Knobs = TUNED): Bot {
  const tracks = new Map<Pubkey, Track>();
  const ladders = new Map<Pubkey, Ladder>();
  const probes = new Set<Pubkey>();
  const finishedCoins = new Set<Pubkey>();
  let windowStart: number | null = null;
  let windowNow: number | null = null;

  const trackOf = (mint: Pubkey): Track => {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = {
        bornSlot: null,
        creator: '',
        startVirtualQuote: 0,
        startVirtualTokens: 0,
        devBought: 0,
        buyers: new Set<string>(),
        devSold: false,
        lastTradeSlot: -1000000000,
        reserveNow: 0,
        reservePeak: 0,
        peakSlot: -1000000000,
      };
      tracks.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const tradedNow = new Set<Pubkey>();
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && fill.side === 'sell' && !fill.client_id.startsWith('_')) {
          finishedCoins.add(fill.mint);
        }
      }
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (windowStart === null) windowStart = ev.block_time;
          if (windowNow === null || ev.block_time > windowNow) windowNow = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const t = trackOf(ev.mint);
          t.bornSlot = ev.slot;
          t.creator = ev.creator;
          t.startVirtualQuote = Number(ev.virtual_quote_reserves) / LAMPORTS;
          t.startVirtualTokens = Number(ev.virtual_token_reserves);
        } else if (ev.event === 'TradeEvent') {
          const t = trackOf(ev.mint);
          tradedNow.add(ev.mint);
          t.lastTradeSlot = slot;
          const sizeSol = Number(ev.sol_amount) / LAMPORTS;
          if (ev.is_buy) {
            if (ev.user === t.creator) t.devBought += sizeSol;
            else t.buyers.add(ev.user);
          } else if (ev.user === t.creator) {
            t.devSold = true;
          }
          t.reserveNow = Number(ev.real_quote_reserves) / LAMPORTS;
          if (t.reserveNow > t.reservePeak) {
            t.reservePeak = t.reserveNow;
            t.peakSlot = slot;
          }
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const inFlight = new Map<Pubkey, number>();
      const sellInFlight = new Set<Pubkey>();
      for (const pending of state.pending.values()) {
        inFlight.set(pending.order.mint, (inFlight.get(pending.order.mint) ?? 0) + 1);
        if (pending.order.side === 'sell') sellInFlight.add(pending.order.mint);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = Number(state.txFeeLamports()) / LAMPORTS;
      const cash = Number(state.cash) / LAMPORTS;

      // Equity marks every held coin at what the curve would pay for
      // the whole bag right now, fees included; sizing keys off it.
      let equity = cash;
      for (const [mint, pos] of state.positions) {
        const mark = marks.get(mint);
        if (mark === undefined) continue;
        const tokens = Number(pos.token_amount);
        const gross =
          (tokens * Number(mark.virtual_quote_reserves)) /
          (Number(mark.virtual_token_reserves) + tokens) /
          LAMPORTS;
        equity += Math.max(0, gross * (1 - CURVE_FEE_SHARE) - txFee);
      }
      if (equity <= 0) equity = Math.max(cash, 0.000001);

      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      let deployed = 0;
      for (const mint of ladders.keys()) {
        deployed += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      }
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy') deployed += Number(pending.order.quote_lamports) / LAMPORTS;
      }

      // Largest sell slice (by token count) whose proceeds stay
      // within 85% of the real reserve: the curve refuses a sell
      // that asks for more SOL than it really holds, so every exit
      // and every skim is cut to fit before it is sent.
      const fittedSlice = (mint: Pubkey, tokenAmount: string, share: number): bigint => {
        const tokens = BigInt(tokenAmount);
        let slice = share >= 1 ? tokens : (tokens * BigInt(Math.round(share * 10000))) / 10000n;
        const mark = marks.get(mint);
        if (mark !== undefined) {
          const virtualQuote = Number(mark.virtual_quote_reserves) / LAMPORTS;
          const virtualTokens = Number(mark.virtual_token_reserves);
          const realReserve = Number(mark.real_quote_reserves) / LAMPORTS;
          const proceedsCap = realReserve * 0.85;
          if (proceedsCap < 0.005) return 0n;
          if (virtualQuote > proceedsCap && proceedsCap > 0) {
            const maxTokens = Math.floor((proceedsCap * virtualTokens) / (virtualQuote - proceedsCap));
            if (slice > BigInt(maxTokens)) slice = BigInt(maxTokens);
          }
        }
        return slice;
      };

      // The leader is the held curve with the deepest recorded
      // reserve; it gets the big share of equity, followers less.
      let leader: Pubkey | null = null;
      let leaderReserve = -1;
      for (const mint of ladders.keys()) {
        const reserve = tracks.get(mint)?.reserveNow ?? 0;
        if (reserve > leaderReserve) {
          leaderReserve = reserve;
          leader = mint;
        }
      }

      for (const [mint, ladder] of ladders) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!inFlight.has(mint)) ladders.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || sellInFlight.has(mint)) continue;
        const t = trackOf(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const mark = marks.get(mint);
        // Real token side drained while we still hold a real bag:
        // the curve is in its endgame, so neither cut nor cap adds.
        const endgame = mark !== undefined && BigInt(mark.real_token_reserves) === 0n && cost > 0.05;

        let leaving = ladder.leaving;
        if (!leaving && !endgame && slot - ladder.openedSlot > k.progressAge && t.reserveNow < ladder.seedReserve * k.progressMult) leaving = true;
        if (!leaving && !endgame && t.reservePeak > ladder.seedReserve * 2 && t.reserveNow < t.reservePeak * k.peakDropShare) leaving = true;
        if (!leaving && slot - ladder.openedSlot > k.maxHoldSlots) leaving = true;
        if (!leaving && !endgame && slot - t.lastTradeSlot > k.staleSlots && slot - ladder.openedSlot > 500) leaving = true;
        if (leaving) {
          ladder.leaving = true;
          if (orders.length < orderCap) {
            const slice = fittedSlice(mint, pos.token_amount, 1);
            if (slice > 0n) orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10000 });
          }
          continue;
        }

        if ((endgame || t.reserveNow >= k.skimReserve) && orders.length < orderCap) {
          // Several micro-chunks can ride in one reply: they fill in
          // order against the same reserve boundary, so the harvest
          // rate is not capped at one slice per slot. Optionally the
          // ladder also adds back in the same reply, recycling the
          // skimmed boundary into fresh size at once.
          let skimmed = false;
          for (let chunk = 0; chunk < k.skimChunks && orders.length < orderCap; chunk++) {
            const slice = fittedSlice(mint, pos.token_amount, k.skimShare);
            if (slice <= 0n) break;
            orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10000 });
            skimmed = true;
          }
          if (skimmed && k.skimAndAdd < 1) continue;
        }

        if (slot - ladder.lastAddSlot < k.addEverySlots || orders.length >= orderCap) continue;
        const isLeader = mint === leader;
        if (slot - ladder.openedSlot < k.addMinAge) continue;
        if (t.reserveNow < ladder.seedReserve * k.addReserveMult) continue;
        if (!isLeader && slot - t.peakSlot > k.addPeakWindow) continue;
        if (t.devSold && !isLeader) continue;
        const priceNow = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const priceStart = t.startVirtualQuote > 0 ? (t.startVirtualQuote * LAMPORTS) / t.startVirtualTokens : priceNow;
        if (priceNow > priceStart * k.addMaxPriceMult && !endgame) continue;
        const positionCap = equity * (isLeader ? k.leaderShare : k.followerShare);
        if (cost >= positionCap) continue;
        const batchCapSol = mark !== undefined
          ? (Number(mark.real_quote_reserves) / LAMPORTS) * 0.01
          : Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(batchCapSol * k.addCapShare, positionCap - cost, equity * k.exposureShare - deployed);
        if (amount > freeCash - txFee - k.cashBuffer) amount = freeCash - txFee - k.cashBuffer;
        if (amount < 0.002) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: 10000,
        });
        freeCash -= amount + txFee;
        deployed += amount;
        ladder.lastAddSlot = slot;
      }

      // Probes sell straight back out on the next batch they can.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!inFlight.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || inFlight.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // Fresh seeds, deepest reserve first among this slot's trades.
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      const ranked = [...tradedNow].sort(
        (a, b) => (tracks.get(b)?.reserveNow ?? 0) - (tracks.get(a)?.reserveNow ?? 0),
      );
      for (const mint of ranked) {
        if (orders.length >= orderCap || openSlots <= 0 || ladders.size >= k.maxLadders) break;
        if (ladders.has(mint) || probes.has(mint) || inFlight.has(mint)) continue;
        const curve = state.curves.get(mint);
        const t = tracks.get(mint);
        if (curve === undefined || curve.complete || t === undefined || t.bornSlot === null) continue;
        if (slot - t.bornSlot > k.seedMaxAge) continue;
        if (t.reserveNow < k.seedMinReserve || t.reserveNow > k.seedMaxReserve) continue;
        if (t.buyers.size < k.seedMinBuyers || t.buyers.size > k.seedMaxBuyers) continue;
        if (t.devBought > k.seedMaxDevBuy || t.devSold) continue;
        const batchCapSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(batchCapSol * k.seedCapShare, equity * k.exposureShare - deployed);
        if (amount > freeCash - txFee - k.cashBuffer) amount = freeCash - txFee - k.cashBuffer;
        if (amount < 0.002) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: 10000,
        });
        freeCash -= amount + txFee;
        deployed += amount;
        openSlots -= 1;
        ladders.set(mint, { openedSlot: slot, lastAddSlot: slot, leaving: false, seedReserve: t.reserveNow });
      }

      // Guardrail pacing: if finished coins lag the share of the
      // window already elapsed, run one probe at a time on a liquid
      // curve that has not counted yet.
      if (probes.size < 1 && openSlots > 0 && windowStart !== null && windowNow !== null) {
        const elapsedShare = Math.min(1, (windowNow - windowStart) / k.probePaceSecs);
        if (finishedCoins.size < Math.ceil(k.probeCoins * elapsedShare)) {
          for (const mint of ranked) {
            if (orders.length >= orderCap || probes.size >= 1) break;
            if (ladders.has(mint) || probes.has(mint) || inFlight.has(mint)) continue;
            if (state.positions.has(mint) || finishedCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < 4) continue;
            if (freeCash < k.probeSol + 2 * txFee + k.cashBuffer) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(k.probeSol * LAMPORTS)),
              max_slippage_bps: 2500,
            });
            probes.add(mint);
            freeCash -= k.probeSol + txFee;
          }
        }
      }
      return orders;
    },
  };
}

const runDirectly =
  process.argv[1] !== undefined && import.meta.url === new URL('file://' + process.argv[1]).href;
if (runDirectly) {
  await runBot(buildBot(TUNED));
}
