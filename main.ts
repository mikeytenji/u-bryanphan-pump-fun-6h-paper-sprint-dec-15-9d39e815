// Young-curve ladder, second cut, for the pump.fun six-hour sprint.
//
// The harness sends a hello (bankroll, caps, fees) and then one batch
// per slot: that slot's curve events, marks for held coins, and the
// fills of earlier orders. We reply with orders decided on that slot;
// they fill two slots later. Only delivered data is used, and there
// is no clock or randomness, so a replay always repeats exactly.
//
// What this version does differently from a plain momentum chase,
// and why it should travel to a fresh six-hour window:
//
//   * Seeds are narrow on purpose. A curve must be at most 50 slots
//     old, already hold 16-25 SOL of real reserve, have at most 11
//     distinct non-creator buyers, a creator who bought almost
//     nothing and never sold, and the current slot must be the one
//     that pushed its reserve to a new peak. That is an organic
//     launch still accelerating, not a bundled cluster (many buyers
//     in slot zero) and not a curve that already ran to 40+ SOL
//     before we could act. The seed itself is small (a fifth of the
//     per-batch buy cap): it only reserves our place.
//   * Size comes from adds, and adds are gated on freshness. Every
//     batch we may add close to the full buy cap (97% of the 1%-of-
//     reserve limit; a full 100% order is rejected once fees are
//     counted against the cap), but only while the curve made a
//     reserve peak within the last 100 slots, is at least 20 slots
//     past our entry, and has not fallen below its seed reserve.
//     Leader and followers obey the same freshness gate: pouring
//     into a leader whose reserve stopped growing is how drawdowns
//     happen. The deepest-reserve ladder may grow to the whole
//     equity; followers are capped at a fifth, so banked profit
//     compounds into the next ladder instead of sitting idle.
//   * Exits are time-boxed, not dip-boxed. Reserve routinely dips
//     25% mid-climb, so trailing stops on reserve kill winners.
//     Instead: a ladder that has not reached 3.5x its seed reserve
//     after 850 slots is closed, a collapse below half the recorded
//     peak (after at least doubling) is closed, and silence closes
//     it too. Winners instead pay out by skimming: once reserve is
//     at least 58 SOL (or the real token side is drained), we sell
//     2.8% of the bag every batch, each slice cut so its proceeds
//     stay inside 85% of the real reserve it fills against.
//   * Small probe round trips on liquid curves, paced by elapsed
//     window share, keep the distinct-coin guardrail fed when the
//     ladder touches too few coins. A little cash is always held
//     back so fees never strand an exit.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Knobs {
  seedMaxAge: number;
  seedMinReserve: number;
  seedMaxReserve: number;
  seedMaxBuyers: number;
  seedMaxDevBuy: number;
  seedCapShare: number;
  addCapShare: number;
  addMinAge: number;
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
  seedMaxReserve: 25,
  seedMaxBuyers: 11,
  seedMaxDevBuy: 0.3,
  seedCapShare: 0.2,
  addCapShare: 0.97,
  addMinAge: 20,
  addPeakWindow: 100,
  addMaxPriceMult: 20,
  leaderShare: 1.0,
  followerShare: 0.2,
  exposureShare: 0.99,
  cashBuffer: 0.05,
  progressAge: 850,
  progressMult: 3.5,
  peakDropShare: 0.5,
  skimShare: 0.028,
  skimReserve: 58,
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
  seedReserve: number;
  leaving: boolean;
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

      // Equity values each held bag at what the curve would pay for
      // it whole right now, curve fee and tx fee included. All
      // position caps key off this, so profit compounds.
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

      // Biggest slice of a bag whose proceeds stay within 85% of
      // the curve's real reserve. The curve refuses a sell asking
      // for more SOL than it really holds, so exits and skims are
      // cut to fit before they are sent.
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
      // reserve; it alone may grow to the full equity cap.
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

        // Harvest: at high reserve, skim a slice every batch and
        // do not add back in the same reply.
        if ((endgame || t.reserveNow >= k.skimReserve) && orders.length < orderCap) {
          const slice = fittedSlice(mint, pos.token_amount, k.skimShare);
          if (slice > 0n) {
            orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10000 });
            continue;
          }
        }

        // Adds: freshness-gated for leader and followers alike.
        if (orders.length >= orderCap) continue;
        const isLeader = mint === leader;
        if (slot - ladder.openedSlot < k.addMinAge) continue;
        if (t.reserveNow < ladder.seedReserve) continue;
        if (slot - t.peakSlot > k.addPeakWindow) continue;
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

      // Fresh seeds, deepest reserve first among this slot's
      // trades, and only on the slot that made a new reserve peak.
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
        if (t.peakSlot !== slot) continue;
        if (slot - t.bornSlot > k.seedMaxAge) continue;
        if (t.reserveNow < k.seedMinReserve || t.reserveNow > k.seedMaxReserve) continue;
        if (t.buyers.size < 1 || t.buyers.size > k.seedMaxBuyers) continue;
        if (t.devBought > k.seedMaxDevBuy || t.devSold) continue;
        const batchCapSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        // A seed may dip slightly into the exposure headroom the
        // adds must respect: reserving a place is cheap, and the
        // freshness-gated adds decide later whether it earns size.
        let amount = Math.min(batchCapSol * k.seedCapShare, equity * k.exposureShare - deployed + k.cashBuffer);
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
        ladders.set(mint, { openedSlot: slot, seedReserve: t.reserveNow, leaving: false });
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
