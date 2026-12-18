# DEMOCRAT — Solana Live Trading

A single-wallet, user-directed Solana trading starter for mainnet. This project is **live execution only**: it does not include paper trading, coordinated wallet rotation, wash trading, artificial volume generation, or market-cap targeting.

## Scope

- One explicitly configured wallet.
- Jupiter quote/swap integration for user-requested trades.
- Explicit BUY/SELL command with mint, input amount, and slippage cap.
- Pre-trade balance/quote checks and a final confirmation prompt.
- Transaction signature and confirmation reporting.
- Private keys are read from environment variables and must never be committed.

This repository is a starter scaffold, not a production-audited trading system. Review and test every change before funding a wallet. Never share your private key or seed phrase.

## Setup

1. Use Python 3.11+.
2. Install dependencies: `pip install -r requirements.txt`.
3. Copy `.env.example` to `.env` and set your Solana RPC URL and wallet secret.
4. Keep `.env` out of version control.
5. Configure the target mint in `.env`; the supplied token address is prefilled as an example.
6. Run `python main.py --help`.

## Safety

- The bot never trades automatically on startup.
- Every trade requires an explicit CLI command and interactive confirmation.
- Slippage is capped by configuration.
- Start with a dedicated wallet containing only funds you can afford to lose.
- Mainnet transactions are irreversible. Network fees, MEV, price impact, token freezes, and liquidity changes can cause losses.
- Verify the token mint independently before trading.

## Token

Example mint: `3Xev8Kqzs32LjETGMXBjRQUnJgChXvA5fzbvApSzpump`

The mint is configuration only; no purchase or sale is initiated by this repository.
