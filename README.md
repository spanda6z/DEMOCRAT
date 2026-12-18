# DEMOCRAT — Solana Token OS

Telegram dashboard for monitoring a Solana token and one configured public wallet.

## Telegram features

- Dashboard: token symbol, contract address, USD price, market cap/FDV, SOL balance, and token balance.
- Commands: `/start`, `/menu`, `/dashboard`, `/refresh`, `/balance`, `/stats`, `/strategy`, `/wallet`, `/deposit`, `/schedule`, `/stop`, and `/help`.
- Inline controls for monitoring state, strategy display, wallet information, schedule, and refresh.
- Refresh edits the current dashboard message when possible instead of posting a new dashboard each time.
- Market data is cached briefly to reduce repeated external requests.
- Telegram access is restricted to the configured `TELEGRAM_CHAT_ID`.
- UTC schedule shown: 08:00–12:00, 14:00–18:00, and 20:00–23:00.

## Display-only strategy presets

- Aggressive: 0.30 SOL / 5–20s
- Normal: 0.17 SOL / 8–45s
- Stealth: 0.09 SOL / 30–120s

These values are reference settings only. Start/Stop toggles the dashboard's monitoring indicator; it does not start or stop trading.

## Run the Telegram bot

1. Use Node.js 18 or newer.
2. Run `npm install`.
3. Set the environment variables from `.env.example`.
4. Set `TELEGRAM_BOT_TOKEN` and your numeric `TELEGRAM_CHAT_ID`.
5. Optionally set `SOLANA_PUBLIC_KEY` and `SOLANA_RPC_URL`.
6. Run `npm start`.
7. Open the bot in Telegram and send `/start`.

Token price and market-cap data come from DexScreener. SOL and SPL token balances are read from the configured Solana RPC endpoint.

## Python quote CLI

The existing `main.py` provides Jupiter quote inspection. It does not sign or broadcast transactions. Install Python dependencies with `pip install -r requirements.txt` and run `python main.py --help`.

## Safety and scope

This repository does not execute trades, generate artificial volume, coordinate self-trading, target market-cap inflation, or transfer SOL. It does not store or require a private key or seed phrase. Never commit secrets. Verify any wallet address independently before sending funds.
