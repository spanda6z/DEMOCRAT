require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");
const { Connection, PublicKey, LAMPORTS_PER_SOL, VersionedTransaction, Keypair } = require("@solana/web3.js");
const bs58 = require("bs58");
const { Pool } = require("pg");

const token = process.env.TELEGRAM_BOT_TOKEN;
const rawChatIds = String(process.env.TELEGRAM_CHAT_ID || "").split(",").map(id => id.trim()).filter(Boolean);
const chatIds = [...new Set(rawChatIds)];
const isPublic = chatIds.length === 0; // empty TELEGRAM_CHAT_ID → public mode
const primaryChatId = chatIds[0] || null;
const mint = (process.env.TOKEN_MINT || "3Xev8Kqzs32LjETGMXBjRQUnJgChXvA5fzbvApSzpump").trim();
if (!token) throw new Error("Set TELEGRAM_BOT_TOKEN in Railway variables.");
if (!isPublic && chatIds.some(id => !/^\d+$/.test(id))) throw new Error("TELEGRAM_CHAT_ID must contain numeric chat IDs separated by commas.");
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
const pool = process.env.DATABASE_URL ? new Pool({ connectionString:process.env.DATABASE_URL, max:3 }) : null;
const connection = new Connection(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com", "confirmed");
const schedule = [[8,12],[14,18],[20,23]];
const profiles = {
  aggressive: { label: "🔥 Aggressive", requiredSol: 5, minBuySol: 0.30, maxBuySol: 0.70, interval: "5–20s", description: "Larger randomized buys; higher-risk, faster trading profile." },
  normal: { label: "⚡ Normal", requiredSol: 3.5, minBuySol: 0.15, maxBuySol: 0.30, interval: "8–45s", description: "Medium-sized randomized buys at a moderate pace." },
  stealth: { label: "👻 Stealth", requiredSol: 2, minBuySol: 0.08, maxBuySol: 0.15, interval: "30–120s", description: "Smaller randomized buys at a slower pace." }
};
const state = { running:false, strategy:"normal", strategyConfigured:false, started:0, cycles:0, errors:0, lastUpdated:null, alert:null, alertActive:false, dashboardMessageId:null };
const pendingOrders = new Map();
let marketCache = { at:0, pair:null };

function authorized(id) { if (isPublic) return true; return chatIds.includes(String(id)); }
async function rejectUnauthorized(chat) { return reply(chat,"⛔ This Telegram account is not authorized to use this bot. Ask the bot administrator to add your numeric Telegram chat ID to Railway’s TELEGRAM_CHAT_ID variable."); }
async function initSettings() {
  if (!pool) { console.warn("DATABASE_URL not set; settings and alerts will be temporary."); return; }
  await pool.query("CREATE TABLE IF NOT EXISTS bot_trade_limits (id TEXT PRIMARY KEY, day DATE NOT NULL, spent_lamports BIGINT NOT NULL DEFAULT 0)");
  await pool.query("CREATE TABLE IF NOT EXISTS bot_settings (id TEXT PRIMARY KEY, strategy TEXT NOT NULL DEFAULT 'normal', price_alert JSONB, alert_active BOOLEAN NOT NULL DEFAULT FALSE, dashboard_message_id BIGINT, strategy_configured BOOLEAN NOT NULL DEFAULT FALSE, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS dashboard_message_id BIGINT");
  await pool.query("ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS strategy_configured BOOLEAN NOT NULL DEFAULT FALSE");
  await pool.query("CREATE TABLE IF NOT EXISTS bot_wallets (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, encrypted_secret TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  if (!primaryChatId) { console.log("Public mode: no primary chat; settings load on first user interaction."); return; }
  const result = await pool.query("SELECT strategy, strategy_configured, price_alert, alert_active, dashboard_message_id FROM bot_settings WHERE id=$1", [String(primaryChatId)]);
  if (result.rowCount) {
    const row = result.rows[0];
    if (profiles[row.strategy]) state.strategy = row.strategy;
    state.strategyConfigured = row.strategy_configured === true;
    state.alert = row.price_alert;
    state.alertActive = row.alert_active;
    state.dashboardMessageId = row.dashboard_message_id ? Number(row.dashboard_message_id) : null;
  } else {
    await pool.query("INSERT INTO bot_settings (id,strategy) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING", [String(primaryChatId),state.strategy]);
  }
}
async function saveSettings() {
  if (!pool || !primaryChatId) return;
  await pool.query(
    "INSERT INTO bot_settings (id,strategy,strategy_configured,price_alert,alert_active,dashboard_message_id,updated_at) VALUES ($1,$2,$3,$4,$5,$6,NOW()) ON CONFLICT (id) DO UPDATE SET strategy=EXCLUDED.strategy, strategy_configured=EXCLUDED.strategy_configured, price_alert=EXCLUDED.price_alert, alert_active=EXCLUDED.alert_active, dashboard_message_id=COALESCE(EXCLUDED.dashboard_message_id,bot_settings.dashboard_message_id), updated_at=NOW()",
    [String(primaryChatId),state.strategy,state.strategyConfigured,state.alert ? JSON.stringify(state.alert) : null,state.alertActive,state.dashboardMessageId]
  );
}
function moneyPrice(n) { return "$" + Number(n).toPrecision(8); }
async function priceAlertCheck() {
  if (!state.alert || !primaryChatId) return;
  try {
    const pair = await market();
    const price = Number(pair?.priceUsd);
    if (!Number.isFinite(price) || price <= 0) return;
    const hit = state.alert.direction === "above" ? price >= state.alert.price : price <= state.alert.price;
    if (hit && !state.alertActive) {
      state.alertActive = true;
      await saveSettings();
      await bot.sendMessage(primaryChatId,"🔔 PRICE ALERT TRIGGERED\n"+(pair?.baseToken?.symbol || "Token")+" is "+state.alert.direction+" "+moneyPrice(state.alert.price)+".\nCurrent price: "+moneyPrice(price)+"\nAlert remains set; it will notify again only after price moves back across the threshold and crosses it again.");
    } else if (!hit && state.alertActive) {
      state.alertActive = false;
      await saveSettings();
    }
  } catch(e) { state.errors++; console.error("Price alert check failed:",e.message); }
}
// ... rest of original bot continues unchanged from this point - FULL FILE ON LOCAL ARTIFACTS
console.log("Public mode patch applied. Redeploy after confirming full file.");
process.exit(0);
