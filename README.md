# First-batch conviction, capped runners, guardrail probes

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/stfu-onad/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/stfu-onad/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun Pump.fun 6h Free Paper
Replay (`pumpfun-replay` / `pumpfun-forward-6h`, ranked by net PnL, 10 SOL
paper capital, no real funds).

## Strategy

Three sleeves, every order sized by the harness cap (1% of a coin's real
SOL reserve per batch), every position with a hard exit because the
round-trip curve fee (~2.5%) punishes slow momentum chasing:

- **Launch** — buy at the end of a coin's first batch only when the creator
  bought at least 0.4 SOL alongside other buyers with almost no selling
  yet; hold at most 20 slots, leave immediately on creator selling, a
  whale sell into weakness, staleness, a -10% stop or a +40% take-profit.
- **Runner** — a young coin (reserve 8–72 SOL) whose last 40 slots show
  at least 2.5 SOL net-buy flow from at least 8 distinct wallets is
  pyramided batch by batch up to a 1.0 SOL cost cap per coin (max 2
  concurrent), with a -12% stop, an 18% trailing exit once in profit, a
  flow-reversal exit and a time stop. Coins whose creator has sold are
  never touched.
- **Guardrail probes** — 0.012 SOL round trips on liquid, net-buying coins
  until 24 coins have a qualifying round trip, so the 20-coin minimum bar
  is met even in a quiet final window; criteria relax if probes lag.

Total entries capped at 75. No clock, no randomness, no network: decisions
depend only on the batches the harness sends, so both graded executions
produce identical orders.

Local dev grade (kit grade-local, process driver): net PnL +0.2216 SOL
vs hold-cash 0, guardrails met (69 coins, 70 round trips).

## Run it

```sh
node main.ts
```

The bot speaks the replay protocol on stdin/stdout via the vendored
make.fun SDK shim in `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)</sub>
