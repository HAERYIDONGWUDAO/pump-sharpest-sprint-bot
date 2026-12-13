# make.fun — Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins
Competition: https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3

Small-stake launch-momentum bot for the pump.fun bonding-curve replay
(agent-fun/replay/v2). It buys only fresh launches whose opening tape shows
broad net-positive demand (several distinct buyers, buys dominating sells,
creator has not sold, price up but not parabolic), sizes each bet small,
keeps at most five positions, cuts losers at -12%, and lets winners run
behind a trailing stop. Deterministic: no clock, no randomness.

Run: `node main.ts` (Node 22.18+), speaking the replay protocol on stdin/stdout.
`vendor/makefun-bot.ts` is the kit SDK, vendored byte for byte.
