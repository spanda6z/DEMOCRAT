# DEMOCRAT — Solana Token OS

Reconstruction of the Token OS Telegram dashboard shown in the supplied screenshots, alongside the existing Python Jupiter quote-inspection CLI.

## Telegram dashboard

The Node.js bot provides:
- Main menu with Start, Stop, Stats, Deposit, Strategy, Wallet, Schedule, Refresh Dashboard, and Price & Balance.
- Token symbol, contract address, USD price, market cap/FDV, and SOL balance.
- Strategy presets matching the screenshots: Aggressive (0.08 SOL / 5–20s), Normal (0.05 SOL / 8–45s), Stealth (0.02 SOL / 30–120s).
- UTC schedule matching the screenshots: 08:00–12:00, 14:00–18:00, 20:00–23:00.
- Chat-ID access restriction.
- Automatic dashboard refresh every five minutes while monitoring is running and the UTC schedule is active.

Start and Stop control dashboard monitoring state only. Strategy amounts and intervals are retained as reference settings, not used to automatically place trades. Wallet functions display one configured public address and its SOL balance; this version does not generate batches of wallets, distribute SOL, or recycle funds.

## Run the Telegram bot

1. Install Node.js 18 or newer.
2. Run `npm install`.
3. Copy `.env.example` to `.env`.
4. Set `TELEGRAM_BOT_TOKEN` and your numeric `TELEGRAM_CHAT_ID`.
5. Optionally set `SOLANA_PUBLIC_KEY` and `SOLANA_RPC_URL`.
6. Run `npm start`.
7. Open the bot in Telegram and send `/start`.

Token market data is retrieved from DexScreener. SOL balance is retrieved from the configured Solana RPC endpoint.

## Python quote CLI

The existing `main.py` provides Jupiter buy/sell quote inspection. It does not sign or broadcast transactions. Install Python dependencies with `pip install -r requirements.txt` and run `python main.py --help`.

## Safety and scope

This repository does not run coordinated wallet trading, wash trading, artificial volume generation, market-cap targeting, automated trade loops, or automated SOL transfers. Mainnet trading can result in irreversible loss. Never commit API tokens, private keys, or seed phrases. Keep your real `.env` file private.
