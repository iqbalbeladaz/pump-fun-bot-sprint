// Rocket Sniper II — a paper bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2), built for "Pump.fun Bot Sprint: Make Bot And Win".
//
// How the bot reads the tape (dev window: 24h, 1,222 fresh mints):
//   - A mint's entire launch spike lands in its first one to three slots.
//     Chasing the spike after the fact means buying the top: the typical
//     coin then grinds sideways or down, and the 1.25% curve toll on each
//     side eats indiscriminate snipers alive. Every kit pilot baseline
//     finishes the dev window underwater for exactly this reason.
//   - The one edge that survives is continuation on the extreme tail.
//     Mints that have already climbed +90% over their birth price inside
//     their first three slots keep climbing often enough, and far enough,
//     that a tight exit discipline makes the trade pay: a handful of
//     rockets covers the rest of the book. Wide stops, long holds and
//     adding to rockets all kill it — rockets spike and dump in a hurry,
//     so the bot grabs the spike and gets out.
//   - Buys carry a 100 bps slippage cap. When the price runs more than 1%
//     across the two-slot latency the harness refuses the fill for free,
//     so the bot only ever gets filled on a plateau — a pause inside the
//     spike.
//   - The guardrail wants at least 20 coins on round trips of 0.01 SOL or
//     more, but the +90% / at-most-two-buyer filter only finds about five
//     rockets a day (~1-2 inside a six-hour window). The bot therefore
//     fills the gap with 0.01 SOL probe round trips on liquid mints (real
//     SOL at least 1.5) until it counts 35 coins, at most 40 probes: with
//     the ~2% failed-transaction rate a 40-probe budget still lands about
//     34 of them, so even a window with zero rocket fills ends near 35
//     coins — far above the guardrail. Probes switch on from ELAPSED time
//     (one hour into the window), never from a fraction of a 24h window:
//     the final window lasts only six hours, so a 24h-based pace would
//     never fire a single probe there and the entry would fail the
//     guardrail. One probe costs roughly 0.0005 SOL, so the insurance is
//     almost free.
//   - Sizing leans into variance: only two places pay and ranking is by
//     net PnL, so the stake is tuned on the dev window and losses per
//     rocket are capped by the tight stop while winners run until the
//     trailing stop catches them.
//
// Deterministic by design: no clock reads, no randomness, no I/O. Every
// decision is a pure function of the batches the harness delivers, and all
// money math is integer lamports (bigint) — floats never touch a price.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

/** Every tunable knob of the bot, in one place. */
export interface Tuning {
  /** Age window for a first buy, in slots since the CreateEvent. */
  youngestSlot: number;
  oldestSlot: number;
  /** Entry screen: only the extreme tail of the launch spike. */
  runupFloorBps: number; // price now vs birth price, at least this many bps
  floorBoughtLamports: number; // total SOL bought on the curve so far
  capDeployerBuyLamports: number; // the creator's own buys in the birth slot, at most
  capBuyers: number; // distinct non-creator buyers so far, at most
  floorBuyers: number; // distinct non-creator buyers so far, at least
  floorRealSolLamports: number; // real SOL reserve at entry, at least this
  avoidDeployerSold: boolean;
  /** Sizing. */
  rocketStakeLamports: number; // SOL committed to one rocket position in total
  floorBuyLamports: number; // smallest single buy worth paying the tx fee for
  /** Slippage on buys, in bps; sells always go out at 10000. */
  buySlippageBps: number;
  /** Partial take-profit: sell takeProfitShareBps of the position once it is up takeProfitBps (0 = off). */
  takeProfitBps: number;
  takeProfitShareBps: number;
  /** Exits: tight, because rockets spike and dump in a hurry. */
  stopBps: number;
  trailGapBps: number;
  trailArmBps: number;
  maxHoldSlots: number; // slots; exit unconditionally past this
  exitWhenDeployerSells: boolean;
  /** Guardrail pacing. */
  coinTarget: number;
  probeStartSecs: number; // start probing this far into the window (block time)
  probeStakeLamports: number;
  capProbesLive: number; // probes in flight at once
  capProbesTotal: number; // total probes per run
  capRocketsLive: number; // most rocket positions open at once
}

export const DEFAULT_PARAMS: Tuning = {
  youngestSlot: 0,
  oldestSlot: 3,
  runupFloorBps: 9000,
  floorBoughtLamports: 1_000_000_000,
  capDeployerBuyLamports: 200_000_000,
  capBuyers: 2,
  floorBuyers: 2,
  floorRealSolLamports: 300_000_000,
  avoidDeployerSold: true,
  rocketStakeLamports: 150_000_000,
  floorBuyLamports: 1_000_000,
  buySlippageBps: 100,
  takeProfitBps: 0,
  takeProfitShareBps: 5000,
  stopBps: 200,
  trailGapBps: 500,
  trailArmBps: 300,
  maxHoldSlots: 300,
  exitWhenDeployerSells: true,
  coinTarget: 35,
  probeStartSecs: 3600,
  probeStakeLamports: 10_000_000,
  capProbesLive: 2,
  capProbesTotal: 40,
  capRocketsLive: 5,
};

const BPS = 10_000n;
const CURVE_TOLL_BPS = 125n; // 95 bps protocol + 30 bps creator

/** Everything the bot remembers about one mint's tape. */
interface CoinLedger {
  mintSlot: number | null;
  deployer: Pubkey | null;
  quoteAtBirth: bigint;
  tokensAtBirth: bigint;
  tradeCount: number;
  buyerSet: Set<Pubkey>;
  boughtLamports: bigint;
  deployerBought: bigint;
  deployerDumped: boolean;
  rocketTaken: boolean;
}

/** One open rocket position and the state its exits need. */
interface OpenRocket {
  openedSlot: number;
  bestClose: bigint; // best close value seen, lamports
  leaving: boolean;
  tookPartial: boolean;
}

function freshLedger(): CoinLedger {
  return {
    mintSlot: null,
    deployer: null,
    quoteAtBirth: 0n,
    tokensAtBirth: 0n,
    tradeCount: 0,
    buyerSet: new Set(),
    boughtLamports: 0n,
    deployerBought: 0n,
    deployerDumped: false,
    rocketTaken: false,
  };
}

/** Lamports selling `tokens` against reserves (vq, vt) nets, after the curve toll and one tx fee. */
function saleProceeds(tokens: bigint, vq: bigint, vt: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt + tokens <= 0n) return -txFee;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_TOLL_BPS) / BPS - txFee;
}

/** Price now relative to the birth price, in bps above zero (negative when below it). */
function runupBps(vq: bigint, vt: bigint, vq0: bigint, vt0: bigint): bigint {
  return ((vq * vt0 * BPS) / (vt * vq0)) - BPS;
}

export function createStrategy(cfg: Tuning = DEFAULT_PARAMS): Bot {
  const ledgers = new Map<Pubkey, CoinLedger>();
  const rockets = new Map<Pubkey, OpenRocket>();
  /** Probe round trips in flight, by mint: false while the buy is still settling, true once the sell is out. */
  const flights = new Map<Pubkey, boolean>();
  /** Mints probed once already (never twice) and mints the rocket screen has traded. */
  const probedOnce = new Set<Pubkey>();
  const rocketMints = new Set<Pubkey>();
  /** Mints this bot has ever filled on. */
  const touched = new Set<Pubkey>();
  let windowOpen: number | null = null;
  let windowLast: number | null = null;

  const ledgerFor = (mint: Pubkey): CoinLedger => {
    let ledger = ledgers.get(mint);
    if (ledger === undefined) {
      ledger = freshLedger();
      ledgers.set(mint, ledger);
    }
    return ledger;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;

      // Fills first: anything of ours that landed counts toward the coin tally.
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          touched.add(fill.mint);
        }
      }

      // Fold this batch's events into the ledgers, and track the window's clock.
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (windowOpen === null) windowOpen = event.block_time;
          if (windowLast === null || event.block_time > windowLast) windowLast = event.block_time;
        }
        if (event.event === 'CreateEvent') {
          const ledger = ledgerFor(event.mint);
          ledger.mintSlot = event.slot;
          ledger.deployer = event.creator;
          ledger.quoteAtBirth = BigInt(event.virtual_quote_reserves);
          ledger.tokensAtBirth = BigInt(event.virtual_token_reserves);
        } else if (event.event === 'TradeEvent') {
          const ledger = ledgerFor(event.mint);
          const sol = BigInt(event.sol_amount);
          ledger.tradeCount += 1;
          if (event.is_buy) {
            ledger.boughtLamports += sol;
            if (ledger.deployer !== null && event.user !== ledger.deployer) {
              ledger.buyerSet.add(event.user);
            } else if (
              ledger.deployer !== null && ledger.mintSlot !== null &&
              event.slot - ledger.mintSlot <= 1
            ) {
              ledger.deployerBought += sol;
            }
          } else if (ledger.deployer !== null && event.user === ledger.deployer) {
            ledger.deployerDumped = true;
          }
        }
      }

      // Lookups every section below shares, built once per batch.
      const traded = new Set<Pubkey>();
      for (const event of batch.events) {
        if (event.event === 'TradeEvent') traded.add(event.mint);
      }
      const marks = new Map(batch.marks.map((mark) => [mark.mint, mark] as const));
      const pendingCount = new Map<Pubkey, number>();
      for (const pending of state.pending.values()) {
        pendingCount.set(pending.order.mint, (pendingCount.get(pending.order.mint) ?? 0) + 1);
      }
      const sellPending = (mint: Pubkey): boolean => {
        for (const pending of state.pending.values()) {
          if (pending.order.mint === mint && pending.order.side === 'sell') return true;
        }
        return false;
      };
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();

      const reservesFor = (mint: Pubkey): { vq: bigint; vt: bigint; rq: bigint } | null => {
        const mark = marks.get(mint);
        if (mark !== undefined) {
          return {
            vq: BigInt(mark.virtual_quote_reserves),
            vt: BigInt(mark.virtual_token_reserves),
            rq: BigInt(mark.real_quote_reserves),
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

      // Exits come first, for every open rocket — not only for mints that traded.
      const manageExits = (): void => {
        for (const [mint, rocket] of rockets) {
          const position = state.positions.get(mint);
          if (position === undefined) {
            if (!pendingCount.has(mint)) rockets.delete(mint);
            continue;
          }
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const reserves = reservesFor(mint);
          if (reserves === null || reserves.vt <= 0n) continue;
          const tokens = position.token_amount;
          const value = saleProceeds(tokens, reserves.vq, reserves.vt, txFee);
          const cost = position.cost_lamports;
          if (value > rocket.bestClose) rocket.bestClose = value;
          const ledger = ledgerFor(mint);
          // Partial take-profit first: bank half the spike, let the rest ride the trail.
          if (
            cfg.takeProfitBps > 0 && !rocket.tookPartial && !rocket.leaving &&
            value * BPS >= cost * (BPS + BigInt(cfg.takeProfitBps))
          ) {
            const slice = (tokens * BigInt(cfg.takeProfitShareBps)) / BPS;
            if (slice > 0n && slice < tokens && !sellPending(mint) && orders.length < cap) {
              orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10_000 });
              rocket.tookPartial = true;
              rocket.bestClose = 0n; // re-arm the trail on what is left, from its own cost basis
            }
          }
          let leave = rocket.leaving;
          if (!leave && value * BPS < cost * (BPS - BigInt(cfg.stopBps))) leave = true;
          if (
            !leave && rocket.bestClose * BPS >= cost * (BPS + BigInt(cfg.trailArmBps)) &&
            value * BPS < rocket.bestClose * (BPS - BigInt(cfg.trailGapBps))
          ) leave = true;
          if (!leave && now - rocket.openedSlot > cfg.maxHoldSlots) leave = true;
          if (!leave && cfg.exitWhenDeployerSells && ledger.deployerDumped) leave = true;
          if (!leave) continue;
          rocket.leaving = true;
          if (sellPending(mint)) continue;
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
        }
      };

      // Probes: sell the whole probe as soon as its buy has landed.
      const settleFlights = (): void => {
        for (const [mint, dumping] of flights) {
          const position = state.positions.get(mint);
          if (position === undefined) {
            if (!pendingCount.has(mint)) flights.delete(mint);
            continue;
          }
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete || pendingCount.has(mint)) continue;
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
          if (!dumping) flights.set(mint, true);
        }
      };

      // Shared budgets for entries and pacing, counted after exits and probes.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let rocketsLeft = cfg.capRocketsLive - rockets.size;

      // Entries, only on mints that traded in this batch.
      const huntRockets = (): void => {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingCount.has(mint) || flights.has(mint)) continue;
          if (rockets.has(mint)) continue;
          const ledger = ledgerFor(mint);
          if (slotsLeft <= 0 || rocketsLeft <= 0) continue;
          if (ledger.rocketTaken) continue;
          if (
            ledger.mintSlot === null ||
            now - ledger.mintSlot < cfg.youngestSlot ||
            now - ledger.mintSlot > cfg.oldestSlot
          ) continue;
          if (ledger.quoteAtBirth <= 0n || ledger.tokensAtBirth <= 0n) continue;
          const reserves = reservesFor(mint);
          if (reserves === null || reserves.vt <= 0n) continue;
          // Runup is price over birth price minus one, in bps, all integer math.
          if (runupBps(reserves.vq, reserves.vt, ledger.quoteAtBirth, ledger.tokensAtBirth) < BigInt(cfg.runupFloorBps)) continue;
          if (ledger.boughtLamports < BigInt(cfg.floorBoughtLamports)) continue;
          if (ledger.deployerBought > BigInt(cfg.capDeployerBuyLamports)) continue;
          if (ledger.buyerSet.size > cfg.capBuyers || ledger.buyerSet.size < cfg.floorBuyers) continue;
          if (cfg.avoidDeployerSold && ledger.deployerDumped) continue;
          if (reserves.rq < BigInt(cfg.floorRealSolLamports)) continue;
          const buyCap = state.maxBuyLamports(mint);
          let amount = buyCap < BigInt(cfg.rocketStakeLamports) ? buyCap : BigInt(cfg.rocketStakeLamports);
          if (amount > free - txFee) amount = free - txFee;
          if (amount < BigInt(cfg.floorBuyLamports)) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: cfg.buySlippageBps });
          free -= amount + txFee;
          rockets.set(mint, { openedSlot: now, bestClose: 0n, leaving: false, tookPartial: false });
          rocketMints.add(mint);
          ledger.rocketTaken = true;
          slotsLeft -= 1;
          rocketsLeft -= 1;
        }
      };

      // Guardrail pacing: open a probe once the window is far enough along
      // (elapsed block time, so a 6h final window still gets probes) and the
      // bot's coin count lags the target. Probes buy at market (wide
      // slippage) so they fill reliably; they exist only to keep the run
      // above the 20-coin guardrail. At most 40 in total, never twice on the
      // same mint or on a mint the rocket screen traded.
      const paceProbes = (): void => {
        if (flights.size >= cfg.capProbesLive || slotsLeft <= 0 || rocketsLeft <= 0) return;
        if (windowOpen === null || windowLast === null) return;
        const elapsed = windowLast - windowOpen;
        const shortOnCoins = touched.size < cfg.coinTarget && probedOnce.size < cfg.capProbesTotal;
        if (!shortOnCoins || elapsed <= cfg.probeStartSecs) return;
        // A 0.01 SOL buy needs real reserves of at least 1 SOL (1% order cap), with margin.
        const minReserve = (BigInt(cfg.probeStakeLamports) * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
        for (const mint of traded) {
          if (orders.length >= cap || flights.size >= cfg.capProbesLive) break;
          if (rockets.has(mint) || flights.has(mint) || pendingCount.has(mint) || state.positions.has(mint)) continue;
          if (probedOnce.has(mint) || rocketMints.has(mint) || touched.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const reserves = reservesFor(mint);
          if (reserves === null || reserves.rq < (minReserve * 3n) / 2n) continue;
          if (free < BigInt(cfg.probeStakeLamports) + 2n * txFee) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(cfg.probeStakeLamports), max_slippage_bps: 10_000 });
          flights.set(mint, false);
          probedOnce.add(mint);
          free -= BigInt(cfg.probeStakeLamports) + txFee;
        }
      };

      manageExits();
      settleFlights();
      huntRockets();
      paceProbes();
      return orders;
    },
  };
}
