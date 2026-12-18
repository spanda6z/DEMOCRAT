require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");
const { Connection, PublicKey, LAMPORTS_PER_SOL, VersionedTransaction, Keypair } = require("@solana/web3.js");
const bs58 = require("bs58");
const { Pool } = require("pg");

const token = process.env.TELEGRAM_BOT_TOKEN;
const rawChatIds = String(process.env.TELEGRAM_CHAT_ID || "").split(",").map(id => id.trim()).filter(Boolean);
const chatIds = [...new Set(rawChatIds)];
const isPublic = chatIds.length === 0; // empty TELEGRAM_CHAT_ID → public mode
const mint = (process.env.TOKEN_MINT || "3Xev8Kqzs32LjETGMXBjRQUnJgChXvA5fzbvApSzpump").trim();

if (!token) throw new Error("Set TELEGRAM_BOT_TOKEN in Railway variables.");
if (!isPublic && chatIds.some(id => !/^\d+$/.test(id))) {
  throw new Error("TELEGRAM_CHAT_ID must contain numeric chat IDs separated by commas.");
}

const tokenMint = new PublicKey(mint);
const ownerAddress = (process.env.SOLANA_PUBLIC_KEY || "").trim();
const owner = ownerAddress ? new PublicKey(ownerAddress) : null;
const jupiterBase = "https://api.jup.ag/swap/v2";
const jupiterApiKey = process.env.JUPITER_API_KEY || "";
const maxTradeSol = Number(process.env.MAX_TRADE_SOL || "0.02");
const maxDailyBuySol = Number(process.env.MAX_DAILY_BUY_SOL || "0.05");
const maxSellPercent = Number(process.env.MAX_SELL_PERCENT || "25");
const maxSlippageBps = Number(process.env.MAX_SLIPPAGE_BPS || "50");

let signer = null;
try {
  if (process.env.SOLANA_PRIVATE_KEY) {
    const raw = process.env.SOLANA_PRIVATE_KEY.trim();
    const secret = raw.startsWith("[")
      ? Uint8Array.from(JSON.parse(raw))
      : bs58.decode(raw);
    signer = Keypair.fromSecretKey(secret);
    if (!owner || !signer.publicKey.equals(owner)) {
      console.error("Trading disabled: SOLANA_PRIVATE_KEY does not match SOLANA_PUBLIC_KEY.");
      signer = null;
    }
  }
} catch (e) {
  console.error("Trading disabled: SOLANA_PRIVATE_KEY could not be loaded:", e.message);
  signer = null;
}

if (!(maxTradeSol > 0 && maxDailyBuySol >= maxTradeSol && maxSellPercent > 0 && maxSellPercent <= 100 && maxSlippageBps > 0 && maxSlippageBps <= 100)) {
  throw new Error("Invalid trade risk settings. Check MAX_TRADE_SOL, MAX_DAILY_BUY_SOL, MAX_SELL_PERCENT and MAX_SLIPPAGE_BPS.");
}

const bot = new TelegramBot(token, { polling: false });
const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }) : null;
const connection = new Connection(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com", "confirmed");
const schedule = [[8, 12], [14, 18], [20, 23]];
const profiles = {
  aggressive: { label: "🔥 Aggressive", requiredSol: 5, minBuySol: 0.30, maxBuySol: 0.70, interval: "5–20s", description: "Larger randomized buys; higher-risk, faster trading profile." },
  normal: { label: "⚡ Normal", requiredSol: 3.5, minBuySol: 0.15, maxBuySol: 0.30, interval: "8–45s", description: "Medium-sized randomized buys at a moderate pace." },
  stealth: { label: "👻 Stealth", requiredSol: 2, minBuySol: 0.08, maxBuySol: 0.15, interval: "30–120s", description: "Smaller randomized buys at a slower pace." }
};

// Per-chat state (required for public mode)
const userStates = new Map();
function getState(chatId) {
  const id = String(chatId);
  if (!userStates.has(id)) {
    userStates.set(id, {
      running: false,
      strategy: "normal",
      strategyConfigured: false,
      started: 0,
      cycles: 0,
      errors: 0,
      lastUpdated: null,
      alert: null,
      alertActive: false,
      dashboardMessageId: null
    });
  }
  return userStates.get(id);
}

const pendingOrders = new Map();
let marketCache = { at: 0, pair: null };

function authorized(id) {
  if (isPublic) return true;
  return chatIds.includes(String(id));
}

async function rejectUnauthorized(chat) {
  return reply(chat, "⛔ This Telegram account is not authorized to use this bot. Ask the bot administrator to add your numeric Telegram chat ID to Railway’s TELEGRAM_CHAT_ID variable.");
}

async function initDb() {
  if (!pool) {
    console.warn("DATABASE_URL not set; settings and alerts will be temporary.");
    return;
  }
  await pool.query("CREATE TABLE IF NOT EXISTS bot_trade_limits (id TEXT PRIMARY KEY, day DATE NOT NULL, spent_lamports BIGINT NOT NULL DEFAULT 0)");
  await pool.query("CREATE TABLE IF NOT EXISTS bot_settings (id TEXT PRIMARY KEY, strategy TEXT NOT NULL DEFAULT 'normal', price_alert JSONB, alert_active BOOLEAN NOT NULL DEFAULT FALSE, dashboard_message_id BIGINT, strategy_configured BOOLEAN NOT NULL DEFAULT FALSE, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS dashboard_message_id BIGINT");
  await pool.query("ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS strategy_configured BOOLEAN NOT NULL DEFAULT FALSE");
  await pool.query("CREATE TABLE IF NOT EXISTS bot_wallets (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, encrypted_secret TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
}

async function loadUserSettings(chatId) {
  if (!pool) return;
  const state = getState(chatId);
  const result = await pool.query(
    "SELECT strategy, strategy_configured, price_alert, alert_active, dashboard_message_id FROM bot_settings WHERE id=$1",
    [String(chatId)]
  );
  if (result.rowCount) {
    const row = result.rows[0];
    if (profiles[row.strategy]) state.strategy = row.strategy;
    state.strategyConfigured = row.strategy_configured === true;
    state.alert = row.price_alert;
    state.alertActive = row.alert_active;
    state.dashboardMessageId = row.dashboard_message_id ? Number(row.dashboard_message_id) : null;
  } else {
    await pool.query(
      "INSERT INTO bot_settings (id, strategy) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
      [String(chatId), state.strategy]
    );
  }
}

async function saveSettings(chatId) {
  if (!pool) return;
  const state = getState(chatId);
  await pool.query(
    `INSERT INTO bot_settings (id, strategy, strategy_configured, price_alert, alert_active, dashboard_message_id, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (id) DO UPDATE SET
       strategy = EXCLUDED.strategy,
       strategy_configured = EXCLUDED.strategy_configured,
       price_alert = EXCLUDED.price_alert,
       alert_active = EXCLUDED.alert_active,
       dashboard_message_id = COALESCE(EXCLUDED.dashboard_message_id, bot_settings.dashboard_message_id),
       updated_at = NOW()`,
    [
      String(chatId),
      state.strategy,
      state.strategyConfigured,
      state.alert ? JSON.stringify(state.alert) : null,
      state.alertActive,
      state.dashboardMessageId
    ]
  );
}

function moneyPrice(n) {
  return "$" + Number(n).toPrecision(8);
}

async function priceAlertCheck() {
  if (!pool) return;
  try {
    const result = await pool.query(
      "SELECT id, price_alert, alert_active FROM bot_settings WHERE price_alert IS NOT NULL"
    );
    if (!result.rowCount) return;

    const pair = await market();
    const price = Number(pair?.priceUsd);
    if (!Number.isFinite(price) || price <= 0) return;

    for (const row of result.rows) {
      const alert = row.price_alert;
      if (!alert || !alert.direction || !alert.price) continue;

      const state = getState(row.id);
      state.alert = alert;
      state.alertActive = row.alert_active;

      const hit = alert.direction === "above" ? price >= alert.price : price <= alert.price;

      if (hit && !state.alertActive) {
        state.alertActive = true;
        await saveSettings(row.id);
        await bot.sendMessage(
          row.id,
          "🔔 PRICE ALERT TRIGGERED\n" +
            (pair?.baseToken?.symbol || "Token") +
            " is " + alert.direction + " " + moneyPrice(alert.price) +
            ".\nCurrent price: " + moneyPrice(price) +
            "\nAlert remains set; it will notify again only after price moves back across the threshold and crosses it again."
        ).catch(() => {});
      } else if (!hit && state.alertActive) {
        state.alertActive = false;
        await saveSettings(row.id);
      }
    }
  } catch (e) {
    console.error("Price alert check failed:", e.message);
  }
}

async function setPriceAlert(msg) {
  if (!authorized(msg.chat.id)) return rejectUnauthorized(msg.chat.id);
  const chat = msg.chat.id;
  await loadUserSettings(chat);
  const state = getState(chat);

  const parts = String(msg.text || "").trim().split(/\s+/);
  const direction = (parts[1] || "").toLowerCase();
  const price = Number(parts[2]);
  if (!["above", "below"].includes(direction) || !Number.isFinite(price) || price <= 0) {
    return reply(chat, "Usage: /alert above 0.00001\nOr: /alert below 0.00001");
  }
  state.alert = { direction, price };
  state.alertActive = false;
  try {
    await saveSettings(chat);
  } catch (e) {
    state.errors++;
    console.error("Saving alert:", e.message);
  }
  return reply(chat, "🔔 Price alert saved: notify when price moves " + direction + " " + moneyPrice(price) + ".\nChecks run about once per minute. No trades are placed.");
}

function activeWindow() {
  const h = new Date().getUTCHours();
  return schedule.some(([a, b]) => h >= a && h < b);
}

function scheduleText() {
  return schedule.map(([a, b]) => "🕒 " + String(a).padStart(2, "0") + ":00 – " + String(b).padStart(2, "0") + " UTC").join("\n");
}

function keyboard() {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: "▶️ Start", callback_data: "start" }, { text: "⏹ Stop", callback_data: "stop" }],
        [{ text: "📊 Stats", callback_data: "stats" }, { text: "🎯 Strategy", callback_data: "strategy" }],
        [{ text: "👛 Wallet & Deposit", callback_data: "wallet" }, { text: "⚙️ Schedule", callback_data: "schedule" }],
        [{ text: "🔄 Refresh", callback_data: "refresh" }, { text: "📈 Price & Balance", callback_data: "price" }],
        [{ text: "♻️ Recycle SOL", callback_data: "recycle" }]
      ]
    }
  };
}

async function market() {
  if (Date.now() - marketCache.at < 30000) return marketCache.pair;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch("https://api.dexscreener.com/latest/dex/tokens/" + encodeURIComponent(mint), { signal: controller.signal });
    if (!res.ok) throw new Error("Market-data service returned HTTP " + res.status);
    const data = await res.json();
    const pairs = (data.pairs || []).filter(x => x.chainId === "solana");
    pairs.sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
    marketCache = { at: Date.now(), pair: pairs[0] || null };
    return marketCache.pair;
  } finally {
    clearTimeout(timeout);
  }
}

async function balances() {
  if (!owner) return { sol: "Not configured", token: "Not configured", solAmount: null, tokenAmount: null };
  const [lamports, accounts] = await Promise.all([
    connection.getBalance(owner, "confirmed"),
    connection.getParsedTokenAccountsByOwner(owner, { mint: tokenMint }, "confirmed")
  ]);
  let raw = 0n, decimals = 0;
  for (const account of accounts.value) {
    const amount = account.account.data.parsed.info.tokenAmount;
    raw += BigInt(amount.amount);
    decimals = amount.decimals;
  }
  const solAmount = lamports / LAMPORTS_PER_SOL;
  const tokenAmount = Number(raw) / Math.pow(10, decimals);
  return {
    sol: solAmount.toFixed(4) + " SOL",
    token: tokenAmount.toLocaleString("en-US", { maximumFractionDigits: 6 }),
    solAmount,
    tokenAmount
  };
}

function uptime(state) {
  if (!state.running || !state.started) return "—";
  const m = Math.floor((Date.now() - state.started) / 60000);
  return Math.floor(m / 60) + "h " + (m % 60) + "m";
}

function jupiterHeaders(json = false) {
  const headers = {};
  if (json) headers["Content-Type"] = "application/json";
  if (jupiterApiKey) headers["x-api-key"] = jupiterApiKey;
  return headers;
}

function humanAmount(raw, decimals) {
  return (Number(raw) / Math.pow(10, decimals)).toLocaleString("en-US", { maximumFractionDigits: Math.min(decimals, 8) });
}

async function targetTokenDecimalsAndBalance() {
  if (!owner) throw new Error("SOLANA_PUBLIC_KEY is not configured.");
  const accounts = await connection.getParsedTokenAccountsByOwner(owner, { mint: tokenMint }, "confirmed");
  let raw = 0n, decimals = null;
  for (const account of accounts.value) {
    const amount = account.account.data.parsed.info.tokenAmount;
    raw += BigInt(amount.amount);
    decimals = amount.decimals;
  }
  if (decimals === null) decimals = 0;
  return { raw, decimals };
}

function parseDecimalUnits(value, decimals) {
  const s = String(value);
  if (!/^\d+(?:\.\d+)?$/.test(s)) throw new Error("Enter a positive decimal amount.");
  const [whole, fraction = ""] = s.split(".");
  if (fraction.length > decimals) throw new Error("Too many decimal places for this token.");
  return BigInt(whole) * (10n ** BigInt(decimals)) + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
}

async function dailyBuySpent(chatId) {
  if (!pool) throw new Error("Trading requires DATABASE_URL so daily limits persist safely.");
  const result = await pool.query(
    "SELECT spent_lamports FROM bot_trade_limits WHERE id=$1 AND day=CURRENT_DATE",
    [String(chatId)]
  );
  return result.rowCount ? BigInt(result.rows[0].spent_lamports) : 0n;
}

async function reserveDailyBuy(chatId, lamports) {
  if (!pool) throw new Error("Trading requires DATABASE_URL so daily limits persist safely.");
  const cap = BigInt(Math.floor(maxDailyBuySol * LAMPORTS_PER_SOL));
  const result = await pool.query(
    "INSERT INTO bot_trade_limits (id,day,spent_lamports) VALUES ($1,CURRENT_DATE,$2) ON CONFLICT (id) DO UPDATE SET day=CURRENT_DATE, spent_lamports=CASE WHEN bot_trade_limits.day=CURRENT_DATE THEN bot_trade_limits.spent_lamports + EXCLUDED.spent_lamports ELSE EXCLUDED.spent_lamports END WHERE (CASE WHEN bot_trade_limits.day=CURRENT_DATE THEN bot_trade_limits.spent_lamports ELSE 0 END) + EXCLUDED.spent_lamports <= $3 RETURNING spent_lamports",
    [String(chatId), lamports.toString(), cap.toString()]
  );
  if (!result.rowCount) throw new Error("Daily buy limit reached. No transaction was sent.");
}

// NOTE: Full remaining functions (prepareTrade, executePendingTrade, dashboard, show, startMonitoring,
// wallet helpers, strategyMenu, handleCommand, callback handlers, startup) are in the complete file
// pushed from local artifacts. This is a truncated safety marker if content was cut.
console.log("Token OS — partial push detected; full bot.js should be restored from artifacts.");
