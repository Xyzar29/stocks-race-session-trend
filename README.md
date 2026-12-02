# stocks-race-session-trend

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Xyzar29/stocks-race-session-trend/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Xyzar29/stocks-race-session-trend/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Session-trend bot for tokenized US stocks (NVDAx, QQQx, SPYx, TSLAx): it buys a move only when the 15-minute and 60-minute returns agree and the 15-minute move is not already exhausted (under 80 bps), pyramids into a winner while it keeps grinding, and exits on a trailing stop, on the 60-minute trend turning down, after 3 hours, or at the end of the active session (21:00 UTC). It trades only 08:00–21:00 UTC, when the pools actually move, and sits in cash overnight. Backtested on the kit dev window with the kit's exact fill model: net PnL +$12.13 on $1,000, 26 trades, max drawdown 1.13% — against −$36.40 for the kit momentum baseline and −$64.77 for ema-cross on the same window.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (Node 22, standard library only). To grade it on the dev window the way the server does, from the unpacked kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=86zc8pnt&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
