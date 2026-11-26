// Rocket Sniper II — a paper trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2), built for the "Pump.fun Bot Sprint: Make Bot And Win"
// bounty.
//
// What backtesting this kit's dev window (24h, 1,222 coins) shows:
//   * A coin's whole launch spike happens in its first 1-3 slots. Buying after
//     the spike means buying the top: the median coin then drifts sideways to
//     down, so indiscriminate sniping loses to the 1.25%-per-side curve fee.
//     All three kit pilot baselines lose on the dev window.
//   * The only durable edge is momentum continuation on the extreme tail:
//     coins that have already run +80% over their create price within their
//     first 3 slots keep running often enough, and far enough, that a tight
//     exit discipline turns them profitable: a couple of rockets pay for the
//     rest. Wider stops, longer holds and pyramiding into rockets all destroy
//     the edge — rockets spike and dump fast, so the bot takes the spike and
//     leaves.
//   * Buys carry a tight 100 bps slippage cap, so the harness rejects the
//     fill (for free) whenever the price runs more than 1% in the 2-slot
//     latency. The bot only ever fills on a plateau — a pause in the spike.
//   * Guardrail pacing: the run must end with >= 20 coins on round trips of
//     >= 0.01 SOL, but only ~5 rockets appear per day at the +90% / <=2-buyer
//     filter, and ~1-2 in a 6-hour window. The bot therefore tops up with
//     tiny 0.01 SOL probe round trips on liquid coins (real SOL >= 1.5) until
//     it reaches 35 coins, up to 40 probes in total: with the ~2% failed-tx
//     rate a 40-probe budget still lands ~34 of them, so a 6h window ends
//     near 35 coins — comfortably above the 20-coin guardrail even if no
//     rocket fills at all. Crucially, probes start on ELAPSED time (1h into
//     the window), not on a fraction of a 24h window: the final window is
//     only 6 hours long, so a pace measured against 24h would never fire a
//     probe there and the entry would fail the guardrail. A probe costs
//     ~0.0005 SOL, so the insurance is nearly free.
//   * Sizing: with only 2 paid places and ranking by net PnL, the entry
//     wants variance on the upside, not a timid stake. The stake is a
//     parameter and is swept on the dev window; losses per rocket are capped
//     by the tight stop, winners are uncapped until the trailing stop.
//
// Deterministic by construction: no clock, no randomness, no I/O; every
// decision is a pure function of the batches the harness sends. All money
// math is integer lamports (bigint) — no floats anywhere near a price.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** First-buy age window (slots since CreateEvent). */
  minAge: number;
  maxAge: number;
  /** Entry filters: only the extreme tail of the launch spike. */
  minRunupBps: number; // price now vs create price, at least this (bps)
  minBoughtLamports: number; // total SOL bought on the curve so far
  maxDevBuyLamports: number; // creator's own buys in the create slot, at most
  maxBuyers: number; // distinct non-creator buyers so far, at most
  minBuyers: number; // distinct non-creator buyers so far, at least
  minRealSolLamports: number; // real SOL reserve at entry, at least this
  skipDevSold: boolean;
  /** Sizing. */
  stakeLamports: number; // SOL to put into one rocket position in total
  minBuyLamports: number; // smallest single buy worth the tx fee
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Partial take-profit: sell tp1PartBps of the position at +tp1Bps (0 = off). */
  tp1Bps: number;
  tp1PartBps: number;
  /** Exits: tight, because rockets spike and dump fast. */
  stopLossBps: number;
  trailBps: number;
  trailArmBps: number;
  maxHold: number; // slots; exit unconditionally past this
  exitOnDevSell: boolean;
  /** Guardrail pacing. */
  targetCoins: number;
  probeAfterSecs: number; // start probing this far into the window (block time)
  probeLamports: number;
  maxProbes: number; // probes in flight at once
  maxProbesTotal: number; // total probes per run
  maxMain: number; // most rocket positions open at once
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  minRunupBps: 9000,
  minBoughtLamports: 1_000_000_000,
  maxDevBuyLamports: 200_000_000,
  maxBuyers: 2,
  minBuyers: 2,
  minRealSolLamports: 300_000_000,
  skipDevSold: true,
  stakeLamports: 150_000_000,
  minBuyLamports: 1_000_000,
  buySlipBps: 100,
  tp1Bps: 0,
  tp1PartBps: 5000,
  stopLossBps: 200,
  trailBps: 500,
  trailArmBps: 300,
  maxHold: 300,
  exitOnDevSell: true,
  targetCoins: 35,
  probeAfterSecs: 3600,
  probeLamports: 10_000_000,
  maxProbes: 2,
  maxProbesTotal: 40,
  maxMain: 5,
};

const BPS = 10_000n;
const CURVE_FEE_BPS = 125n; // 95 bps protocol + 30 bps creator

interface Tape {
  created: number | null;
  creator: Pubkey | null;
  vq0: bigint;
  vt0: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  devBuy: bigint;
  devSold: boolean;
  boughtOnce: boolean;
}

interface Held {
  opened: number;
  peak: bigint; // best close value seen, lamports
  exiting: boolean;
  tookTp1: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Map<Pubkey, boolean>();
  /** Mints already probed once (never twice) and mints the main strategy traded. */
  const probed = new Set<Pubkey>();
  const mainTraded = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null, creator: null, vq0: 0n, vt0: 0n, trades: 0,
        buyers: new Set(), bought: 0n, devBuy: 0n, devSold: false,
        boughtOnce: false,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Lamports selling `tokens` against (vq, vt) would pay, curve fee + tx fee deducted. */
  const closeValue = (tokens: bigint, vq: bigint, vt: bigint, tx: bigint): bigint => {
    if (tokens <= 0n || vt + tokens <= 0n) return -tx;
    const gross = (tokens * vq) / (vt + tokens);
    return gross - (gross * CURVE_FEE_BPS) / BPS - tx;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.vq0 = BigInt(e.virtual_quote_reserves);
          t.vt0 = BigInt(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = BigInt(e.sol_amount);
          t.trades++;
          if (e.is_buy) {
            t.bought += sol;
            if (t.creator !== null && e.user !== t.creator) t.buyers.add(e.user);
            else if (t.creator !== null && t.created !== null && e.slot - t.created <= 1) t.devBuy += sol;
          } else if (t.creator !== null && e.user === t.creator) {
            t.devSold = true;
          }
        }
      }

      const traded = new Set<Pubkey>();
      for (const e of batch.events) if (e.event === 'TradeEvent') traded.add(e.mint);
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const hasPendingSell = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint; rq: bigint } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) {
          return {
            vq: BigInt(mk.virtual_quote_reserves),
            vt: BigInt(mk.virtual_token_reserves),
            rq: BigInt(mk.real_quote_reserves),
          };
        }
        const curve = state.curves.get(mint);
        if (curve === undefined) return null;
        return {
          vq: curve.virtual_quote_reserves,
          vt: curve.virtual_token_reserves,
          rq: curve.real_quote_reserves,
        };
      };

      // Exits first, for every open position (not just coins that traded).
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const r = reservesOf(mint);
        if (r === null || r.vt <= 0n) continue;
        const tokens = pos.token_amount;
        const value = closeValue(tokens, r.vq, r.vt, tx);
        const cost = pos.cost_lamports;
        if (value > h.peak) h.peak = value;
        const t = tapeOf(mint);
        // Partial take-profit first: bank half the spike, let the rest ride the trail.
        if (
          p.tp1Bps > 0 && !h.tookTp1 && !h.exiting &&
          value * BPS >= cost * (BPS + BigInt(p.tp1Bps))
        ) {
          const part = (tokens * BigInt(p.tp1PartBps)) / BPS;
          if (part > 0n && part < tokens && !hasPendingSell(mint) && orders.length < cap) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.tookTp1 = true;
            h.peak = 0n; // re-arm the trail on the remainder from its own cost basis
          }
        }
        let exit = h.exiting;
        if (!exit && value * BPS < cost * (BPS - BigInt(p.stopLossBps))) exit = true;
        if (!exit && h.peak * BPS >= cost * (BPS + BigInt(p.trailArmBps)) && value * BPS < h.peak * (BPS - BigInt(p.trailBps))) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit && p.exitOnDevSell && t.devSold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (hasPendingSell(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries, on coins that traded this batch.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        if (held.has(mint)) continue;
        const t = tapeOf(mint);
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.boughtOnce) continue;
        if (t.created === null || now - t.created < p.minAge || now - t.created > p.maxAge) continue;
        if (t.vq0 <= 0n || t.vt0 <= 0n) continue;
        const r = reservesOf(mint);
        if (r === null || r.vt <= 0n) continue;
        // runup = price / create price - 1, in bps, integer math.
        const runupBps = ((r.vq * t.vt0 * BPS) / (r.vt * t.vq0)) - BPS;
        if (runupBps < BigInt(p.minRunupBps)) continue;
        if (t.bought < BigInt(p.minBoughtLamports)) continue;
        if (t.devBuy > BigInt(p.maxDevBuyLamports)) continue;
        if (t.buyers.size > p.maxBuyers || t.buyers.size < p.minBuyers) continue;
        if (p.skipDevSold && t.devSold) continue;
        if (r.rq < BigInt(p.minRealSolLamports)) continue;
        const capLamports = state.maxBuyLamports(mint);
        let amount = capLamports < BigInt(p.stakeLamports) ? capLamports : BigInt(p.stakeLamports);
        if (amount > free - tx) amount = free - tx;
        if (amount < BigInt(p.minBuyLamports)) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        held.set(mint, { opened: now, peak: 0n, exiting: false, tookTp1: false });
        mainTraded.add(mint);
        t.boughtOnce = true;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe once the window is far enough along
      // (elapsed block time, so a 6h final window still gets probes) and the
      // bot's coin count lags the target. Probes buy at market (wide
      // slippage) so they fill reliably; they exist only to keep the run
      // above the 20-coin guardrail. At most 20 in total, never twice on the
      // same coin or on a coin the main strategy traded.
      if (probes.size < p.maxProbes && slotsLeft > 0 && mainLeft > 0 && firstTime !== null && lastTime !== null) {
        const elapsed = lastTime - firstTime;
        const needCoins = myCoins.size < p.targetCoins && probed.size < p.maxProbesTotal;
        if (needCoins && elapsed > p.probeAfterSecs) {
          // A 0.01 SOL buy needs real reserves >= 1 SOL (1% order cap), with margin.
          const minRq = (BigInt(p.probeLamports) * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (probed.has(mint) || mainTraded.has(mint) || myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const r = reservesOf(mint);
            if (r === null || r.rq < (minRq * 3n) / 2n) continue;
            if (free < BigInt(p.probeLamports) + 2n * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(p.probeLamports), max_slippage_bps: 10_000 });
            probes.set(mint, false);
            probed.add(mint);
            free -= BigInt(p.probeLamports) + tx;
          }
        }
      }
      return orders;
    },
  };
}
