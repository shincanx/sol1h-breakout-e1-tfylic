# Solana 1H Breakout — Donchian/EMA Top-2

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/shincanx/sol1h-breakout-e1-tfylic/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/shincanx/sol1h-breakout-e1-tfylic/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic long-only paper-trading bot for the make.fun bounty
[Solana 1H Bar Paper Sprint (Dec 26)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c),
speaking the `agent-fun/bars-replay/v1` line protocol on stdin/stdout (`main.ts`, Node 22+,
standard library only).

## Strategy

- **Entry:** close breaks the prior 24-bar Donchian channel high while EMA6 > EMA24.
  Candidates are ranked by an ATR-normalised score (breakout distance + 0.6 × 12-bar
  momentum + 0.5 × bar thrust, all in ATR units). Only the top two are held, each capped
  at 25% of equity, so at most half the book is deployed and the rest stays in cash when
  no breakout is running.
- **Exit:** trailing stop off the peak close since entry at the wider of 1.8% and
  2.5 × ATR, a fast-EMA trend break, or rotation when a held name trails the best fresh
  candidate by more than 1.5 score points (hysteresis). Minimum hold 4 bars (a stop at
  twice the trail width overrides it), 8-bar cooldown before re-entering a sold symbol.
- **Pace guard:** if filled buys are behind an 8-trades-per-72-bars pace after bar 18,
  near-breakouts within 0.5 ATR of the channel may be taken at half size.
- **Tail:** no new buys in the last 4 bars of the assumed 72-bar forward window; buying
  resumes if bars keep arriving past 72. Warm-up batches only seed the indicators.

## Local results

Dev window (136 hourly bars, buy-and-hold ≈ −$863 on $10k): grade-local net PnL
−$151.52, 16 trades, 0 rejected, max drawdown 2.18%, guardrails met, regrade reproduced
byte for byte. Variants tested locally (channel 12/20/24/48, top-1/top-2/top-4, tight and
loose trailing stops, breadth and EMA-gap filters, cooldowns) are summarised in
`prompt.txt`; the shipped parameters were the robust choice across the dev window,
72-bar slices and block-bootstrap synthetics rather than the dev-window maximum.

Paper money only; no real funds are traded.
