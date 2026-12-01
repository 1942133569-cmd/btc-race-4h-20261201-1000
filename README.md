# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/1942133569-cmd/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/1942133569-cmd/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A pace-aware dip-ladder grid bot for cbBTC on 1-minute bars: it buys dips and sells rips in $100 tranches around a moving reference, cuts any tranche that falls 0.75% under its buy price, and paces itself to clear 20 trades inside the 4-hour race window. Pure Node 22, no dependencies, deterministic: two runs on the same bars send the same orders.

Local grade on the published dev window: net PnL +$11.34 on $1,000, 88 trades, max drawdown 3.3% (kit `grade-local --driver process`, L1 reproduced).

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (see `vendor/makefun-bars.ts`, a byte-identical copy of the kit SDK shim).

---

<sub>Entered on [make.fun](https://make.fun/?ref=1942133569-cmd&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
