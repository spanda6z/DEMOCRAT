# DEMOCRAT — Solana Token OS

Telegram dashboard for monitoring a Solana token and one configured public wallet.

## Telegram features

- Dashboard: token symbol, contract address, USD price, market cap/FDV, SOL balance, and SPL token balance.
- Commands: `/start`, `/menu`, `/dashboard`, `/refresh`, `/balance`, `/stats`, `/strategy`, `/wallet`, `/deposit`, `/schedule`, `/alert`, `/alerts`, `/clearalert`, `/stop`, and `/help`.
- Price alerts checked about once per minute; notifications are sent on threshold crossings rather than repeated every poll.
- Strategy selection and price-alert settings are saved in the configured PostgreSQL database when `DATABASE_URL` is available.
- Refresh edits the existing dashboard message when possible to reduce chat spam.
- Market data is cached for 30 seconds.
- Telegram access is restricted to the configured `TELEGRAM_CHAT_ID`.

## Price alerts

Set a USD price alert in Telegram:
- `/alert above 0.00001`
- `/alert below 0.00001`
- `/alerts` to view the current alert.
- `/clearalert` to remove it.

An alert fires when the price crosses the selected threshold, then rearms after price moves back to the other side. Alerts are informational only.

## Display-only strategy presets

- Aggressive: 0.30 SOL / 5–20s
- Normal: 0.17 SOL / 8–45s
- Stealth: 0.09 SOL / 30–120s

These values are reference settings only. Start/Stop toggles the dashboard's monitoring indicator; it does not start or stop trading.

## Environment

Set the variables from `.env.example` in Railway. `DATABASE_URL` enables persistent strategy and alert settings. The bot can start without it, but settings then remain temporary and reset when the process restarts.

## Safety and scope

This repository does not execute trades, generate artificial volume, coordinate self-trading, target market-cap inflation, or transfer SOL. It does not store or require a private key or seed phrase. Never commit secrets. Verify any wallet address independently before sending funds.
