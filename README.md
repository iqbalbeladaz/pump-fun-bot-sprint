# Rocket Sniper II — Pump.fun Bot Sprint: Make Bot And Win

[![make.fun](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/iqbalbeladaz/pump-fun-bot-sprint/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/iqbalbeladaz/pump-fun-bot-sprint/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A paper trading bot for pump.fun bonding curves, entered in the
[make.fun bounty "Pump.fun Bot Sprint: Make Bot And Win"](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
($2, deadline 28 Nov 2026 15:00 WIB). The bot trades paper SOL on a replay
of pump.fun chain data (`agent-fun/replay/v2`), ranked on net PnL. It runs on
Node 22 with zero dependencies: `node /bot/main.ts`.

## Strategy

Backtesting the kit's 24h dev window (1,222 coins) shows a coin's whole
launch spike happens in its first 1–3 slots, so indiscriminate sniping buys
the top and loses to the 1.25%-per-side curve fee — all three kit pilot
baselines lose on dev. The only durable edge is **momentum continuation on
the extreme tail**:

- **Entry** — only coins that already ran **+90% over create price within
  their first 3 slots**, with ≥1 SOL bought, creator buys ≤0.2 SOL, exactly
  **2 distinct non-creator buyers** (one buyer is usually the dev's cluster,
  three or more is a bundle waiting to dump), creator not sold, real SOL
  reserve ≥0.3. Stake 0.15 SOL per rocket, buys capped at 100 bps slippage
  so fills only land on a plateau.
- **Exits, tight** — 2% stop loss, 5% trailing stop armed at +3%, 300-slot
  max hold, immediate exit when the creator sells. Rockets spike and dump
  fast; the bot takes the spike and leaves.
- **Guardrail pacing** — the run must end with ≥20 coins on round trips of
  ≥0.01 SOL, but only ~5 rockets a day pass the filter (~1–2 in a 6h
  window). The bot tops up with tiny 0.01 SOL probe round trips on liquid
  coins (real SOL ≥1.5) until it reaches 35 coins, up to 40 probes. Probes
  start on **elapsed time (1h into the window)**, not on a fraction of a 24h
  window — the final window is only 6 hours long, so a 24h-based pace would
  never fire a probe there and the entry would fail the guardrail.

All money math is integer lamports (`bigint`); the bot is deterministic by
construction — no clock, no randomness, no I/O, a pure function of the
batches the harness sends.

## Verification (local simulator, kit dev window)

| Window | Net PnL | Coins | Max DD |
| --- | --- | --- | --- |
| 24h dev | **+0.086 SOL** | 39 | 0.41% |
| 6h slice 0–6h | −0.007 SOL | 35 | 0.12% |
| 6h slice 6–12h | −0.032 SOL | 36 | 0.32% |
| 6h slice 12–18h | **+0.049 SOL** | 37 | 0.42% |
| 6h slice 18–24h | −0.019 SOL | 35 | 0.20% |

Dev halves both positive (+0.025 / +0.061 SOL). The 6h slices show the
honest shape of this edge: it is concentrated in 2 winner rockets per day
(+0.042 / +0.075 SOL); a 6h window with no big winner lands near breakeven
minus ~0.007 SOL of probe costs. Every 6h slice clears the 20-coin
guardrail with 35+ coins.

Parameter sweeps behind these numbers: stake 0.15 SOL beats 0.10/0.20/0.40;
+90% runup with exactly 2 buyers beats +80%/+100%/+110% and 1–3 buyers;
stop-loss / trailing-stop levels do not move the result (rockets gap
through them in a single slot); partial take-profit does not help.

## Layout

- `main.ts` — entrypoint (`node /bot/main.ts`)
- `strategy.ts` — the strategy, written from scratch
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim,
  vendored byte for byte
- `LICENSE` — MIT

## License

MIT — see [LICENSE](LICENSE).
