# DEMOCRAT — Solana Token OS

Telegram dashboard for monitoring a Solana token and one configured public wallet.

## Telegram features

- Dashboard: token symbol, contract address, USD price, market cap/FDV, SOL balance, and SPL token balance.
- Commands: `/start`, `/menu`, `/dashboard`, `/refresh`, `/balance`, `/stats`, `/strategy`, `/generatewallet`, `/wallet`, `/deposit`, `/schedule`, `/alert`, `/alerts`, `/clearalert`, `/buy`, `/sell`, `/halt`, `/resume`, `/stop`, and `/help`.
- Price alerts checked about once per minute; notifications are sent on threshold crossings rather than repeated every poll.
- Strategy selection and price-alert settings are saved in the configured PostgreSQL database when `DATABASE_URL` is available.
- Dashboard, strategy selection, and strategy changes edit the same Telegram message; the dashboard message ID is persisted in PostgreSQL to avoid repeated bot messages.
- Strategy funding reserve presets: Aggressive 5 SOL, Normal 3.5 SOL, Stealth 2 SOL. These are suggested wallet funding requirements, not trade sizes or automatic deposits.
- `/generatewallet` creates one Solana wallet per authorized account. Its private key is encrypted at rest in PostgreSQL using `WALLET_ENCRYPTION_KEY`; the key is revealed in the private chat when generated, and `/wallet backup` explicitly reveals it again for recovery.
- Market data is cached for 30 seconds.
- Telegram access is restricted to the configured `TELEGRAM_CHAT_ID`.

## Price alerts

Set a USD price alert in Telegram:
- `/alert above 0.00001`
- `/alert below 0.00001`
- `/alerts` to view the current alert.
- `/clearalert` to remove it.

An alert fires when the price crosses the selected threshold, then rearms after price moves back to the other side. Alerts are informational only.

## Manual swaps (opt-in)

- `/buy 0.01` prepares a SOL-to-token swap.
- `/sell 100` prepares a target-token-to-SOL swap.
- Every swap requires a fresh Jupiter quote and a separate Telegram confirmation.
- Quotes expire after 25 seconds. There is no scheduled or unattended trading.
- `/halt` cancels pending quotes and blocks new swaps; `/resume` unlocks manual swaps.
- Defaults: 0.02 SOL maximum per buy, 0.05 SOL maximum daily buys, 25% of current token holdings maximum per sell, and 50 bps (0.5%) slippage.
- Daily buy reservations are persisted in PostgreSQL. Trading is disabled without `DATABASE_URL`.

For generated-wallet encryption, add `WALLET_ENCRYPTION_KEY` as a Railway secret. Generate a 32-byte key with `openssl rand -hex 32`. Keep this key backed up securely; losing it means the encrypted generated-wallet private keys cannot be recovered. Never rotate it without first decrypting and re-encrypting saved wallets. Wallet generation requires PostgreSQL and a private Telegram chat. The private key is shown in Telegram, so save it offline and delete the Telegram message after backing it up.

To enable the separate configured trading signer, add `SOLANA_PRIVATE_KEY` as a Railway secret (base58-encoded 64-byte Solana secret key, or JSON byte array) and ensure its public key exactly matches `SOLANA_PUBLIC_KEY`. Never paste the key into Telegram, ChatGPT, GitHub, logs, or source files. Use a dedicated low-balance hot wallet and fund it only with amounts you can afford to lose. An optional `JUPITER_API_KEY` improves API access; without it, Jupiter's keyless rate limit applies.

## Display-only strategy presets

- Aggressive: 0.30 SOL / 5–20s
- Normal: 0.17 SOL / 8–45s
- Stealth: 0.09 SOL / 30–120s

These values are reference settings only. Start/Stop toggles the dashboard's monitoring indicator; it does not start or stop trading.

## Environment

Set the variables from `.env.example` in Railway. `DATABASE_URL` enables persistent strategy and alert settings. The bot can start without it, but settings then remain temporary and reset when the process restarts.

## Safety and scope

This bot only executes individually requested swaps after the authorized Telegram user reviews and confirms each quote. It does not run multi-wallet cycles, coordinated self-trading, artificial-volume strategies, or market-cap inflation. The signing key is read only from the Railway environment and must never be committed. Swaps are irreversible and can lose funds; independently verify the wallet and every transaction.
