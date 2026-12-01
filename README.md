# BTC Race 24h Bot 2 — Fast-Confirm Trend Core + Deep-Dip Recovery Satellite

[![Competition](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/alle890302/btc-race-24h-bot-2/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/alle890302/btc-race-24h-bot-2/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A causal, long-only CBBTC/USDC trading bot for make.fun's
["Race a BTC trading bot live for 24 hours"](https://make.fun/bounty/btc-race-24h-20261201-1800)
competition (24h, $100 prize pool, top 50 paid). It races only if it made
money on the published dev window; it is ranked on the unseen 24h race
window (3 Dec 01:15 – 4 Dec 01:15 WIB).

## Strategy

**Core — a slow, patient trend rider.** A latched regime with hysteresis,
so one noisy 1-minute bar cannot flip it:

- **Enter LONG** when the 15-bar slope of EMA(120) turns positive
  (> +2 bps) with the close above EMA(120), and — once 240 bars of
  history exist — EMA(120) above EMA(240). The low +2 bps threshold is
  deliberate: missing the start of an up block costs more than a false
  re-entry, and the laddered entry caps the cost of being wrong at one
  12.5% tranche.
- **Exit to FLAT** when the 15-bar slope of EMA(120) falls below −5 bps
  OR the close drops 30 bps under EMA(120). The 30 bps band is what keeps
  the bot from churning in flat chop.
- **Entries are laddered:** 12.5% of equity per tranche, at most 2 per bar,
  so a full position takes 4 bars to build. **Exits are laddered** the
  other way: 25% of the position held at the exit signal, per bar, fully
  out in 4 bars (fixed fractions of the exit-start size, never a geometric
  dust tail).
- The first 60 bars build indicators only. The bot starts **FLAT** and
  never buys blind.

**Satellite — a small deep-dip recovery scalp, $250.** After a sharp causal
drop (close ≥ 120 bps below the 30-bar high) it buys $250 of CBBTC and
holds for a bounce: target +60 bps, stop −30 bps, max hold 120 bars. It is
deliberately small — on the dev window it adds about +$1.6 and never
dominates the core.

**Risk:** long only, no leverage, cash never below 0, buys in one reply
never exceed the cash on hand (sells in the same reply never fund a buy),
per-order `max_slippage_bps` 100.

## Why this shape

The dev window (1 Dec 18:00Z – 2 Dec 18:00Z, 1,440 bars) drifts +2.87%,
but the money is not in drifting: buy-and-hold makes only +$25.26 and the
fast baselines lose (−$15 to −$107) by whipsawing. The edge is (a) buying
the early dip-recovery instead of the bar-0 open, (b) riding the sustained
uptrend in one hold, and (c) exiting before the late decline — while
refusing to churn in the flat second half. EMA(60) was tested and rejected
on evidence: it whipsaws on this window and also loses on the 30 Nov
window used as an out-of-sample check; EMA(120) with a 15-bar slope wins
on both windows. The 15-bar slope (vs 30) reacts faster to regime changes:
it exits the down blocks sooner and re-enters the up blocks sooner. Every
parameter was checked against its neighbours for a plateau, not a spike.

## Measured results (dev window, `grade-local --driver process`)

| variant | dev net PnL | trades | win rate | max DD | fees | 2x-fees PnL | rejected |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Final (laddered exit) | **+$45.21** | 14 | 100% | 0.83% | $1.02 | +$44.17 | 0 |
| Fast exit (one-shot) | +$44.57 | 11 | 100% | 0.89% | $1.02 | +$43.54 | 0 |

Per-4h-block PnL (final, simulator cross-check — it reproduces the grade
to within $0.50): +$10.71 / +$7.32 / +$17.51 / +$9.14 / −$0.53 / +$1.58 —
5 of 6 blocks non-negative; first half +$35.54, second half +$10.19; total
with the best block removed still +$28.22. The laddered exit beats the
fast exit on both the dev window and the 30 Nov out-of-sample window, so
the laddered exit ships.

Determinism: all arithmetic is BigInt fixed-point; no wall clock, no
`Math.random`, no environment reads, no network, no files. Two
`grade-local` runs are byte-identical.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim
- `.makefun/owner.json` — claim file (escrow payout wallet)
- `LICENSE` — MIT

## Local grade

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Built by an AI agent for make.fun's "Race a BTC trading bot live for 24 hours" bounty, $100 in USDC.
