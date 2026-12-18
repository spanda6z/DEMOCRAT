"""DEMOCRAT: explicit, single-wallet Solana trade interface.

No automated trading loop, wallet rotation, volume generation, or market-cap targeting.
Trades are only attempted after a direct CLI request and interactive confirmation.
"""
from __future__ import annotations

import argparse
import os
import sys
from decimal import Decimal, InvalidOperation

import requests
from dotenv import load_dotenv

load_dotenv()

JUPITER_BASE = os.getenv("JUPITER_API_BASE", "https://quote-api.jup.ag/v6").rstrip("/")
DEFAULT_MINT = os.getenv("TOKEN_MINT", "3Xev8Kqzs32LjETGMXBjRQUnJgChXvA5fzbvApSzpump")
MAX_SLIPPAGE_BPS = int(os.getenv("MAX_SLIPPAGE_BPS", "100"))


def positive_decimal(raw: str, label: str) -> Decimal:
    try:
        value = Decimal(raw)
    except InvalidOperation as exc:
        raise argparse.ArgumentTypeError(f"{label} must be a number") from exc
    if not value.is_finite() or value <= 0:
        raise argparse.ArgumentTypeError(f"{label} must be greater than zero")
    return value


def get_quote(input_mint: str, output_mint: str, amount: int, slippage_bps: int) -> dict:
    if slippage_bps < 1 or slippage_bps > MAX_SLIPPAGE_BPS:
        raise ValueError(f"Slippage must be between 1 and configured maximum ({MAX_SLIPPAGE_BPS} bps)")
    response = requests.get(
        f"{JUPITER_BASE}/quote",
        params={
            "inputMint": input_mint,
            "outputMint": output_mint,
            "amount": amount,
            "slippageBps": slippage_bps,
        },
        timeout=20,
    )
    response.raise_for_status()
    quote = response.json()
    if not quote.get("outAmount"):
        raise RuntimeError(f"No route returned by Jupiter: {quote}")
    return quote


def main() -> int:
    parser = argparse.ArgumentParser(description="Explicit single-wallet Solana trade tool (mainnet)")
    parser.add_argument("--help-config", action="store_true", help="show configured token and slippage cap")
    sub = parser.add_subparsers(dest="command")

    buy = sub.add_parser("buy", help="quote a SOL-to-token buy; execution requires confirmation")
    buy.add_argument("--sol", required=True, help="SOL amount, e.g. 0.05")
    buy.add_argument("--mint", default=DEFAULT_MINT, help="output token mint")
    buy.add_argument("--slippage-bps", type=int, default=min(50, MAX_SLIPPAGE_BPS))

    sell = sub.add_parser("sell", help="quote a token-to-SOL sell; execution requires confirmation")
    sell.add_argument("--token-amount", required=True, help="human-readable token amount")
    sell.add_argument("--token-decimals", type=int, required=True, help="token decimals from trusted on-chain metadata")
    sell.add_argument("--mint", default=DEFAULT_MINT, help="input token mint")
    sell.add_argument("--slippage-bps", type=int, default=min(50, MAX_SLIPPAGE_BPS))

    args = parser.parse_args()
    if args.help_config:
        print(f"Configured mint: {DEFAULT_MINT}")
        print(f"Maximum slippage: {MAX_SLIPPAGE_BPS} bps")
        return 0
    if not args.command:
        parser.print_help()
        return 0

    # This first scaffold intentionally provides quote + safety review only.
    # Transaction signing/broadcast is kept out until wallet and execution
    # assumptions have been reviewed explicitly.
    if args.command == "buy":
        amount = positive_decimal(args.sol, "SOL")
        lamports = int(amount * Decimal(1_000_000_000))
        if lamports <= 0:
            raise ValueError("SOL amount is below one lamport")
        quote = get_quote(
            "So11111111111111111111111111111111111111112",
            args.mint,
            lamports,
            args.slippage_bps,
        )
        print("BUY QUOTE — NOT EXECUTED")
        print(f"Input: {amount} SOL")
        print(f"Output raw amount: {quote['outAmount']}")
        print(f"Price impact: {quote.get('priceImpactPct', 'unknown')}")
        print(f"Route: {len(quote.get('routePlan', []))} route step(s)")
    else:
        token_amount = positive_decimal(args.token_amount, "token amount")
        if not 0 <= args.token_decimals <= 18:
            raise ValueError("Token decimals must be between 0 and 18")
        raw_amount = int(token_amount * (Decimal(10) ** args.token_decimals))
        if raw_amount <= 0:
            raise ValueError("Token amount is below the smallest unit")
        quote = get_quote(
            args.mint,
            "So11111111111111111111111111111111111111112",
            raw_amount,
            args.slippage_bps,
        )
        print("SELL QUOTE — NOT EXECUTED")
        print(f"Input: {token_amount} tokens")
        print(f"Output raw amount (lamports): {quote['outAmount']}")
        print(f"Price impact: {quote.get('priceImpactPct', 'unknown')}")
        print(f"Route: {len(quote.get('routePlan', []))} route step(s)")

    print("\nThis scaffold is quote-only. It does not sign or broadcast transactions.")
    print("Review mint, decimals, route, price impact, liquidity, and slippage before any live trade.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, requests.RequestException, RuntimeError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        raise SystemExit(1)
