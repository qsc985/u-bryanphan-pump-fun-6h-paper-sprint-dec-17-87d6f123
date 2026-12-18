# Second-Wind Ignition — Pump.fun 6H Paper Sprint bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) [![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/qsc985/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) [![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/qsc985/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's `pumpfun-forward-6h`
replay (agent-fun/replay/v2): 10 SOL paper capital, at most 5 open
positions, buys capped at 1% of a coin's real SOL reserve per reply,
ranked by net PnL. Guardrails: a ≥ 0.01 SOL round trip on at least 20
distinct coins, max drawdown ≤ 50%, and net PnL > 0 to be
prize-eligible. Paper money only.

## Strategy

**Wait for the second wave, size into strength, leave mechanically.**

Chasing a pump.fun coin's first vertical candle usually buys the top,
and ~1.25% fees per side punish every false start. Coins that keep
going tend to show renewed broad buying after the first burst. This bot
trades that re-acceleration instead:

- **Entry** — over the last 75 slots (~30 s): net inflow ≥ 7 SOL from
  18+ buy trades by 15+ distinct buyers, no single buyer over 55% of buy
  SOL, sells under 45% of buys, price up 15%–65% across the window, and
  the newer half of the window still net-buying at least a quarter of
  the whole (a dying spike is rejected). The coin must be ~5 min to
  ~2.2 h old with real reserve 6–60 SOL and a creator who has not sold.
  Only coins that traded in the current batch are considered, and only
  the best-scoring candidate is taken per batch. First stake 0.09 SOL,
  clipped to 0.9% of real reserve so latency drift cannot reject it.
  Each coin is entered at most once — re-entries tested poorly.
- **Pyramid** — while a position is up 20%+ and the last 45 slots still
  net-buy ≥ 0.8 SOL from 4+ buyers, add 0.11 SOL (90-slot cooldown) up
  to 0.85 SOL per coin and 1.8 SOL total exposure, at most 4 positions.
- **Exit** — sell everything on the first of: −6% stop-loss (on the
  fee- and impact-adjusted close value), +70% take-profit, trailing stop
  (armed at +10%, out 15% below the best close value), flow flip (net
  outflow > 1.2 SOL over 30 slots while under +10%), or a ~4.5 min time
  stop (waived while up 40%+).
- **Pacing** — if distinct-coin progress lags the clock, the entry bar
  drops in steps (net inflow 1.2 SOL past ~2.2 h, then 0.5 SOL past
  ~3.6 h); past ~4.7 h with the 20-coin guardrail still unmet,
  minimum-size 0.013 SOL probe round trips on live, non-collapsing
  tapes close the gap. If equity falls below 88% of capital, only
  guardrail probes trade.

The bot is a pure function of the hello/batch stream — no clock, no
randomness, no environment, no network — so the harness's two executions
produce byte-identical action logs. It speaks the replay protocol
directly in `main.ts`; there are no dependencies.

## Layout

- `main.ts` — the entrypoint: protocol handling and the whole strategy.
- `LICENSE` — MIT.
