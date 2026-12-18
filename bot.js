require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");
const { Connection, PublicKey, LAMPORTS_PER_SOL, VersionedTransaction, Keypair } = require("@solana/web3.js");
const bs58Module = require("bs58");
const bs58 = bs58Module.default || bs58Module;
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
  if (!/^\d+(?:\\.\d+)?$/.test(s)) throw new Error("Enter a positive decimal amount.");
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

async function prepareTrade(msg, side) {
  if (!authorized(msg.chat.id)) return;
  const chat = msg.chat.id;
  const state = getState(chat);
  if (!signer) return reply(chat, "Live trading is not configured. Add SOLANA_PRIVATE_KEY securely in Railway. Never send it in Telegram or chat.");
  if (!owner || !signer.publicKey.equals(owner)) return reply(chat, "Trading wallet configuration mismatch. No transaction was created.");
  if (!pool) return reply(chat, "Trading is disabled because DATABASE_URL is required for persistent daily spend limits.");
  if (pendingOrders.size) return reply(chat, "A trade confirmation is already pending. Confirm or cancel it first.");
  const parts = String(msg.text || "").trim().split(/\s+/);
  const amountText = parts[1];
  if (!amountText || !/^\d+(?:\\.\d+)?$/.test(amountText) || Number(amountText) <= 0) {
    return reply(chat, side === "buy" ? "Usage: /buy 0.01\nAmount is SOL." : "Usage: /sell 100\nAmount is target tokens.");
  }
  try {
    let inputMint, outputMint, amount, inputDecimals, displayInput, displayOutput;
    if (side === "buy") {
      const sol = Number(amountText);
      if (!Number.isFinite(sol) || sol > maxTradeSol) throw new Error("Per-buy limit is " + maxTradeSol + " SOL.");
      const lamports = BigInt(Math.floor(sol * LAMPORTS_PER_SOL));
      if (lamports <= 0n) throw new Error("Amount is too small.");
      const spent = await dailyBuySpent(chat);
      const dailyCap = BigInt(Math.floor(maxDailyBuySol * LAMPORTS_PER_SOL));
      if (spent + lamports > dailyCap) throw new Error("Daily buy cap: " + maxDailyBuySol + " SOL. Already reserved today: " + (Number(spent) / LAMPORTS_PER_SOL).toFixed(4) + " SOL.");
      inputMint = "So11111111111111111111111111111111111111112";
      outputMint = mint;
      amount = lamports.toString();
      inputDecimals = 9;
      displayInput = sol + " SOL";
      displayOutput = "target token";
    } else {
      const tokenAmt = Number(amountText);
      if (!Number.isFinite(tokenAmt) || tokenAmt <= 0) throw new Error("Enter a valid token amount.");
      const holding = await targetTokenDecimalsAndBalance();
      const units = parseDecimalUnits(amountText, holding.decimals);
      if (units > holding.raw * BigInt(Math.floor(maxSellPercent * 100)) / 10000n) {
        throw new Error("Sell limit is " + maxSellPercent + "% of the current token balance per trade.");
      }
      if (units > holding.raw) throw new Error("Insufficient token balance.");
      inputMint = mint;
      outputMint = "So11111111111111111111111111111111111111112";
      amount = units.toString();
      inputDecimals = holding.decimals;
      displayInput = tokenAmt + " target tokens";
      displayOutput = "SOL";
    }
    const url = jupiterBase + "/order?" + new URLSearchParams({
      inputMint, outputMint, amount, taker: signer.publicKey.toBase58(),
      slippageBps: String(maxSlippageBps), maxSupportedTransactionVersion: "0"
    });
    const response = await fetch(url, { headers: jupiterHeaders(), signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error("Jupiter order request failed (HTTP " + response.status + ").");
    const order = await response.json();
    if (!order.transaction || !order.requestId) throw new Error(order.errorMessage || "Jupiter did not return an executable order.");
    const id = require("crypto").randomUUID();
    const expiresAt = Date.now() + 25000;
    pendingOrders.set(id, { id, side, order, amount, displayInput, displayOutput, inputDecimals, createdAt: Date.now(), expiresAt, chatId: chat });
    const mintInfo = side === "buy" ? await connection.getParsedAccountInfo(tokenMint, "confirmed") : null;
    const outputDecimals = side === "buy" ? mintInfo?.value?.data?.parsed?.info?.decimals : 9;
    if (!Number.isInteger(outputDecimals)) throw new Error("Could not read target token decimals; no order was prepared.");
    const quotedOut = humanAmount(order.outAmount, outputDecimals) + (side === "buy" ? " target tokens (estimated)" : " SOL");
    const msgText = "⚠️ REVIEW TRADE — NO FUNDS MOVED YET\n\nSide: " + side.toUpperCase() + "\nInput: " + displayInput + "\nQuoted output: " + quotedOut + "\nRouter: " + (order.router || "Jupiter") +
      "\nSlippage setting: " + maxSlippageBps + " bps (" + (maxSlippageBps / 100) + "%)\nWallet: " + signer.publicKey.toBase58() +
      (side === "buy" ? "\nDaily buy cap: " + maxDailyBuySol + " SOL" : "\nPer-sell cap: " + maxSellPercent + "% of token holdings") +
      "\n\nQuote expires shortly. Confirm only if the amount and route are correct.";
    await bot.sendMessage(chat, msgText, {
      reply_markup: {
        inline_keyboard: [[
          { text: "✅ Confirm & execute", callback_data: "trade:confirm:" + id },
          { text: "Cancel", callback_data: "trade:cancel:" + id }
        ]]
      }
    });
  } catch (e) {
    state.errors++;
    console.error("Trade quote failed:", e.message);
    await reply(chat, "Trade not prepared: " + e.message);
  }
}

async function executePendingTrade(chat, id) {
  const pending = pendingOrders.get(id);
  if (!pending) return reply(chat, "This trade is no longer pending. Request a fresh quote.");
  if (Date.now() > pending.expiresAt) {
    pendingOrders.delete(id);
    return reply(chat, "Quote expired. Nothing was signed or sent. Request a fresh quote.");
  }
  if (!signer || !owner || !signer.publicKey.equals(owner)) {
    pendingOrders.delete(id);
    return reply(chat, "Wallet configuration is invalid. Nothing was sent.");
  }
  pendingOrders.delete(id);
  const controller = new AbortController();
  try {
    if (pending.side === "buy") await reserveDailyBuy(chat, pending.amount);
    const tx = VersionedTransaction.deserialize(Buffer.from(pending.order.transaction, "base64"));
    tx.sign([signer]);
    const signedTransaction = Buffer.from(tx.serialize()).toString("base64");
    const timeout = setTimeout(() => controller.abort(), 45000);
    let response;
    try {
      response = await fetch(jupiterBase + "/execute", {
        method: "POST",
        headers: jupiterHeaders(true),
        body: JSON.stringify({ signedTransaction, requestId: pending.order.requestId }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.status !== "Success") {
      throw new Error(result.error || result.errorMessage || "Jupiter execution failed: " + (result.code ?? response.status));
    }
    const signature = result.signature;
    await reply(chat, "✅ SWAP CONFIRMED\nSide: " + pending.side.toUpperCase() + "\nInput: " + pending.displayInput + "\nTransaction: https://solscan.io/tx/" + signature + "\n\nReview the on-chain transaction and wallet balances.");
  } catch (e) {
    const state = getState(chat);
    state.errors++;
    console.error("Trade execution failed:", e.message);
    await reply(chat, "❌ Swap failed or was not confirmed: " + e.message + "\nCheck the wallet and Solscan before retrying. If the request reached Jupiter, verify Solscan before retrying. A reserved daily buy allowance may remain consumed for safety.");
  }
}

async function dashboard(chatId) {
  const state = getState(chatId);
  let pair = null, funds = { sol: "Unavailable", token: "Unavailable" };
  try { pair = await market(); } catch (e) { state.errors++; console.error("Market data:", e.message); }
  try { funds = await balances(); } catch (e) { state.errors++; console.error("Wallet data:", e.message); }
  state.cycles++;
  state.lastUpdated = new Date();
  const price = pair?.priceUsd ? "$" + Number(pair.priceUsd).toPrecision(7) : "Unavailable";
  const capValue = pair?.marketCap || pair?.fdv;
  const cap = capValue ? "$" + Number(capValue).toLocaleString("en-US", { maximumFractionDigits: 0 }) : "Unavailable";
  const p = profiles[state.strategy];
  return [
    "🖥 TOKEN OS DASHBOARD",
    "━━━━━━━━━━━━━━━━━━",
    "🪙 Token: " + (pair?.baseToken?.symbol || "Token"),
    "📄 CA: " + mint,
    "💵 Price: " + price,
    "📊 Market Cap / FDV: " + cap,
    "💰 SOL Balance: " + funds.sol,
    "🪙 Token Balance: " + funds.token,
    "━━━━━━━━━━━━━━━━━━",
    "📡 STATUS",
    state.running ? "🟢 Monitoring enabled" : "⚫ Monitoring stopped",
    "🎯 Strategy preset: " + (state.strategyConfigured ? p.label : "Not selected — configure before starting"),
    "💰 Suggested funding reserve: " + p.requiredSol + " SOL",
    "🛒 Example buy range: " + p.minBuySol.toFixed(2) + "–" + p.maxBuySol.toFixed(2) + " SOL",
    "⏱ Reference interval: " + p.interval,
    "⏱ Uptime: " + uptime(state),
    "━━━━━━━━━━━━━━━━━━",
    "📊 SESSION STATS",
    "🔄 Dashboard refreshes: " + state.cycles,
    "❌ Data errors: " + state.errors,
    "━━━━━━━━━━━━━━━━━━",
    "⏰ SCHEDULE (UTC)",
    scheduleText(),
    "Now: " + (activeWindow() ? "Inside active window" : "Outside active window"),
    "",
    "Updated: " + state.lastUpdated.toISOString(),
    "Price alert: " + (state.alert ? state.alert.direction + " " + moneyPrice(state.alert.price) : "Not set"),
    signer ? "Manual swaps enabled; every trade requires your confirmation." : "Trading disabled until SOLANA_PRIVATE_KEY is securely configured.",
    isPublic ? "🌐 Public mode (anyone can use this bot)" : "🔒 Private mode"
  ].join("\n");
}

async function rememberDashboardMessage(chatId, message) {
  if (!message?.message_id) return;
  const state = getState(chatId);
  state.dashboardMessageId = message.message_id;
  try { await saveSettings(chatId); } catch (e) { console.error("Could not persist dashboard message ID:", e.message); }
}

async function editPanel(chat, messageId, text, replyMarkup) {
  if (!messageId) {
    const sent = await bot.sendMessage(chat, text, { reply_markup: replyMarkup });
    await rememberDashboardMessage(chat, sent);
    return sent;
  }
  const state = getState(chat);
  state.dashboardMessageId = messageId;
  try {
    const edited = await bot.editMessageText(text, { chat_id: chat, message_id: messageId, reply_markup: replyMarkup });
    try { await saveSettings(chat); } catch (e) { console.error("Could not persist dashboard message ID:", e.message); }
    return edited;
  } catch (e) {
    if (String(e.message).includes("message is not modified")) return;
    if (/message to edit not found|message_id_invalid|message can't be edited/i.test(String(e.message))) {
      state.dashboardMessageId = null;
      const sent = await bot.sendMessage(chat, text, { reply_markup: replyMarkup });
      await rememberDashboardMessage(chat, sent);
      return sent;
    }
    throw e;
  }
}

async function show(chat, messageId) {
  await loadUserSettings(chat);
  const state = getState(chat);
  const text = await dashboard(chat);
  const id = messageId || state.dashboardMessageId;
  const sent = await editPanel(chat, id, text, keyboard().reply_markup);
  if (sent?.message_id) await rememberDashboardMessage(chat, sent);
  return sent;
}

async function startMonitoring(chat, messageId) {
  const state = getState(chat);
  try {
    if (!state.strategyConfigured) throw new Error("Choose and save a strategy first. Tap Strategy, select Aggressive, Normal or Stealth, then tap Start again.");
    if (!owner) throw new Error("SOLANA_PUBLIC_KEY is not configured, so the wallet balance cannot be checked.");
    const funds = await balances();
    if (!Number.isFinite(funds.solAmount) || !Number.isFinite(funds.tokenAmount)) {
      throw new Error("The wallet balance could not be verified. Monitoring remains stopped.");
    }
    if (funds.solAmount < profiles[state.strategy].requiredSol) {
      throw new Error("Selected strategy requires at least " + profiles[state.strategy].requiredSol + " SOL in the configured wallet. Detected: " + funds.solAmount.toFixed(4) + " SOL. Fund the wallet and try Start again.");
    }
    state.running = true;
    if (!state.started) state.started = Date.now();
    await show(chat, messageId);
    return true;
  } catch (e) {
    state.running = false;
    state.started = 0;
    state.errors++;
    console.error("Start blocked:", e.message);
    await reply(chat, "⛔ Start blocked: " + e.message + "\nMonitoring remains stopped.");
    return false;
  }
}

async function reply(chat, text, options) {
  return bot.sendMessage(chat, text, options || {});
}

async function stats(chat) {
  const state = getState(chat);
  return reply(chat, "📊 SESSION STATS\nDashboard refreshes: " + state.cycles + "\nData errors: " + state.errors + "\nMonitoring uptime: " + uptime(state) + "\nLast update: " + (state.lastUpdated ? state.lastUpdated.toISOString() : "Never") + "\nNo trading volume or PnL is reported because this bot does not execute trades.");
}

function walletEncryptionKey() {
  const raw = String(process.env.WALLET_ENCRYPTION_KEY || "").trim();
  if (!raw) throw new Error("WALLET_ENCRYPTION_KEY is not configured in Railway.");
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("WALLET_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64).");
  return key;
}

function encryptWalletSecret(secret) {
  const crypto = require("crypto");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", walletEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(".");
}

function decryptWalletSecret(payload) {
  const crypto = require("crypto");
  const [ivB64, tagB64, dataB64] = String(payload).split(".");
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("Stored wallet backup is malformed.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", walletEncryptionKey(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

async function generateWallet(msg) {
  const chat = msg.chat.id;
  if (!authorized(chat)) return rejectUnauthorized(chat);
  if (msg.chat.type !== "private") return reply(chat, "For security, generate wallets only in a private chat with this bot.");
  if (!pool) return reply(chat, "Wallet generation is disabled until DATABASE_URL is configured for encrypted backup storage.");
  let key;
  try { key = walletEncryptionKey(); } catch (e) { return reply(chat, e.message); }
  const existing = await pool.query("SELECT public_key FROM bot_wallets WHERE id=$1", [String(chat)]);
  if (existing.rowCount) return reply(chat, "A wallet is already saved for this account: " + existing.rows[0].public_key + "\nUse /wallet backup to reveal its private key again in this private chat. I will not overwrite an existing wallet.");
  const kp = Keypair.generate();
  const publicKey = kp.publicKey.toBase58();
  const secret = bs58.encode(kp.secretKey);
  const encrypted = encryptWalletSecret(secret);
  await pool.query("INSERT INTO bot_wallets (id,public_key,encrypted_secret) VALUES ($1,$2,$3)", [String(chat), publicKey, encrypted]);
  await reply(chat, "✅ NEW SOLANA WALLET CREATED\n\nPublic address:\n" + publicKey + "\n\nPrivate key (base58):\n" + secret + "\n\nIMPORTANT: Save this private key offline now. Anyone who has it can control the wallet. It is encrypted in the bot database, but you must keep your own backup. This generated wallet is separate from the currently configured trading signer; it will not be used for swaps automatically.");
}

async function walletInfo(chat, backup = false, isPrivate = true) {
  if (!isPrivate) return reply(chat, "Wallet details and private-key backup are available only in a private chat.");
  if (!pool) return reply(chat, "Wallet backup storage is unavailable because DATABASE_URL is not configured.");
  const result = await pool.query("SELECT public_key,encrypted_secret FROM bot_wallets WHERE id=$1", [String(chat)]);
  if (!result.rowCount) return reply(chat, "No generated wallet is saved yet. Use /generatewallet to create one.");
  const row = result.rows[0];
  if (!backup) return reply(chat, "👛 SAVED GENERATED WALLET\nPublic address:\n" + row.public_key + "\n\nEncrypted private-key backup is stored in the bot database. Use /wallet backup only when you need the private key again.");
  try {
    const secret = decryptWalletSecret(row.encrypted_secret);
    return reply(chat, "⚠️ PRIVATE KEY REVEAL\n\nPublic: " + row.public_key + "\n\nPrivate key (base58):\n" + secret + "\n\nDelete this message after saving offline.");
  } catch (e) {
    return reply(chat, "Could not decrypt stored wallet: " + e.message);
  }
}

async function strategyMenu(chat, messageId, requireSelection = false) {
  await loadUserSettings(chat);
  const state = getState(chat);
  const p = profiles[state.strategy];
  const text = (requireSelection ? "⚙️ SETUP REQUIRED\nChoose a strategy before starting. Select one below, review its funding requirement, then return to the dashboard and tap Start.\n\n" : "") +
    "🎯 SELECT STRATEGY\n\nChoose a trading profile. Required SOL is a suggested reserve to cover multiple trades and network/route fees; it is not a charge.\n\n" +
    "🔥 AGGRESSIVE — 5 SOL reserve\nLarger example buys: 0.30–0.70 SOL\n" +
    "⚡ NORMAL — 3.5 SOL reserve\nMedium example buys: 0.15–0.30 SOL\n" +
    "👻 STEALTH — 2 SOL reserve\nSmaller example buys: 0.08–0.15 SOL\n\n" +
    "CURRENT: " + p.label + "\nFunding reserve: " + p.requiredSol + " SOL\nBuy range: " + p.minBuySol.toFixed(2) + "–" + p.maxBuySol.toFixed(2) + " SOL\nReference interval: " + p.interval + "\n" + p.description;
  const markup = {
    inline_keyboard: [
      [{ text: "🔥 Aggressive · 5 SOL", callback_data: "set:aggressive" }],
      [{ text: "⚡ Normal · 3.5 SOL", callback_data: "set:normal" }],
      [{ text: "👻 Stealth · 2 SOL", callback_data: "set:stealth" }],
      [{ text: "⬅️ Back to Dashboard", callback_data: "back:dashboard" }]
    ]
  };
  if (messageId) {
    try {
      return await bot.editMessageText(text, { chat_id: chat, message_id: messageId, reply_markup: markup });
    } catch (e) {
      if (!String(e.message).includes("message is not modified")) {
        return bot.sendMessage(chat, text, { reply_markup: markup });
      }
    }
  }
  return bot.sendMessage(chat, text, { reply_markup: markup });
}

async function handleCommand(msg, command) {
  const publicCommands = new Set(["start", "menu", "dashboard", "refresh", "balance", "stop", "stats", "strategy", "schedule"]);
  if (!authorized(msg.chat.id) && !publicCommands.has(command)) return rejectUnauthorized(msg.chat.id);
  const chat = msg.chat.id;
  try {
    await loadUserSettings(chat);
    const state = getState(chat);
    if (command === "start") return await show(chat);
    if (command === "menu" || command === "dashboard" || command === "refresh" || command === "balance") return await show(chat);
    if (command === "generatewallet") return await generateWallet(msg);
    if (command === "buy" || command === "sell") return await prepareTrade(msg, command);
    if (command === "stop") {
      state.running = false;
      state.started = 0;
      return await reply(chat, "⏹ Monitoring stopped. No trades were running.", keyboard());
    }
    if (command === "stats") return await stats(chat);
    if (command === "strategy") return await strategyMenu(chat, state.dashboardMessageId);
    if (command === "schedule") return await reply(chat, "⚙️ UTC SCHEDULE\n\n" + scheduleText() + "\n\nThis schedule is informational; it does not start trading.");
    if (command === "wallet") {
      const backup = String(msg.text || "").trim().split(/\s+/)[1] === "backup";
      return await walletInfo(chat, backup, msg.chat.type === "private");
    }
    if (command === "deposit") {
      let funds = { sol: "Unavailable", token: "Unavailable" };
      try { funds = await balances(); } catch (e) { state.errors++; }
      return await reply(chat, (owner ? "👛 Public wallet:\n" + owner.toBase58() : "No public wallet configured.") + "\n\nSOL: " + funds.sol + "\nToken: " + funds.token + "\n\nDeposit instructions: verify this address in your own wallet before sending funds. The bot cannot move funds.");
    }
    if (command === "alerts") {
      return await reply(chat, state.alert ? ("Current alert: " + state.alert.direction + " " + moneyPrice(state.alert.price)) : "No price alert set.");
    }
    if (command === "clearalert") {
      state.alert = null;
      state.alertActive = false;
      await saveSettings(chat);
      return await reply(chat, "Price alert cleared.");
    }
    if (command === "help") return await reply(chat, "Commands:\n/start — dashboard\n/strategy — open inline strategy selector\n/generatewallet — create a Solana wallet\n/wallet — show saved generated wallet\n/wallet backup — reveal saved key in private chat\n/buy 0.01 — prepare SOL buy\n/sell 100 — prepare target-token sell\n/alert above 0.00001 — set price alert\n/alerts — view alerts\n/stop — stop monitoring\n/stats — stats\nEvery swap requires your confirmation; no automated trading.");
  } catch (e) {
    const state = getState(chat);
    state.errors++;
    console.error("Command failed:", e.message);
    await reply(chat, "Sorry, that request failed. Check the Railway logs and try again.");
  }
}

for (const command of ["start", "menu", "dashboard", "refresh", "balance", "stop", "stats", "strategy", "wallet", "deposit", "schedule", "alerts", "clearalert", "help", "generatewallet"]) {
  bot.onText(new RegExp("^\\/" + command + "(?:@\\w+)?(?:\\s|$)"), msg => handleCommand(msg, command));
}
bot.onText(/^\/alert(?:@\w+)?(?:\s|$)/, msg => setPriceAlert(msg));
bot.onText(/^\/buy(?:@\w+)?(?:\s|$)/, msg => prepareTrade(msg, "buy"));
bot.onText(/^\/sell(?:@\w+)?(?:\s|$)/, msg => prepareTrade(msg, "sell"));

bot.on("callback_query", async q => {
  const chat = q.message?.chat?.id;
  const action = q.data || "";
  const publicActions = /^(start|stop|stats|refresh|price|strategy|back:dashboard|set:(aggressive|normal|stealth)|schedule)$/;
  if (!authorized(chat) && !publicActions.test(action)) return bot.answerCallbackQuery(q.id, { text: "Admin access required" });
  await loadUserSettings(chat);
  const state = getState(chat);
  try {
    if (action.startsWith("trade:cancel:")) {
      const id = action.split(":")[2];
      pendingOrders.delete(id);
      await bot.answerCallbackQuery(q.id, { text: "Trade cancelled" });
      return await reply(chat, "Trade cancelled. No transaction was signed or sent.");
    }
    if (action.startsWith("trade:confirm:")) {
      const id = action.split(":")[2];
      await bot.answerCallbackQuery(q.id, { text: "Executing confirmed swap" });
      return await executePendingTrade(chat, id);
    }
    if (action === "start") {
      if (!state.strategyConfigured) {
        await bot.answerCallbackQuery(q.id, { text: "Select a strategy first" });
        return await strategyMenu(chat, q.message.message_id, true);
      }
      const started = await startMonitoring(chat, q.message.message_id);
      await bot.answerCallbackQuery(q.id, { text: started ? "Monitoring enabled" : "Start blocked: check wallet balance" });
      return;
    }
    if (action === "stop") {
      state.running = false;
      state.started = 0;
      await bot.answerCallbackQuery(q.id, { text: "Monitoring stopped" });
      return await show(chat, q.message.message_id);
    }
    if (action === "refresh" || action === "price") {
      await bot.answerCallbackQuery(q.id, { text: "Refreshing data" });
      return await show(chat, q.message.message_id);
    }
    if (action === "stats") {
      await bot.answerCallbackQuery(q.id);
      return await stats(chat);
    }
    if (action === "strategy") {
      await bot.answerCallbackQuery(q.id);
      return await strategyMenu(chat, q.message.message_id);
    }
    if (action === "back:dashboard") {
      await bot.answerCallbackQuery(q.id);
      return await show(chat, q.message.message_id);
    }
    if (action.startsWith("set:")) {
      const key = action.split(":")[1];
      if (!profiles[key]) throw new Error("Unknown strategy preset");
      state.strategy = key;
      state.strategyConfigured = true;
      await saveSettings(chat);
      await bot.answerCallbackQuery(q.id, { text: profiles[key].requiredSol + " SOL required" });
      return await show(chat, q.message.message_id);
    }
    if (action === "schedule") {
      await bot.answerCallbackQuery(q.id);
      return await reply(chat, "⚙️ UTC SCHEDULE\n\n" + scheduleText() + "\n\nInformational only.");
    }
    if (action === "wallet" || action === "deposit") return await handleCommand({ chat: q.message.chat, text: "/wallet" }, "wallet");
    if (action === "recycle") {
      await bot.answerCallbackQuery(q.id);
      return await reply(chat, "♻️ Transfers are disabled. No SOL has been moved.");
    }
    await bot.answerCallbackQuery(q.id, { text: "Unknown action" });
  } catch (e) {
    state.errors++;
    console.error("Button action failed:", e.message);
    await bot.answerCallbackQuery(q.id, { text: "Action failed" }).catch(() => {});
    await reply(chat, "That action failed. Please try again.");
  }
});

bot.on("polling_error", e => console.error("Telegram polling error:", e.message));
bot.on("error", e => console.error("Telegram bot error:", e.message));

async function shutdown(signal) {
  console.log("Received " + signal + "; stopping Telegram polling.");
  try { await bot.stopPolling(); } catch (e) { console.error("Polling shutdown:", e.message); }
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

setInterval(priceAlertCheck, 60000);

initDb()
  .catch(e => console.error("Settings database unavailable; continuing with temporary settings:", e.message))
  .finally(() => {
    bot.startPolling();
    console.log("Token OS dashboard online; mode = " + (isPublic ? "PUBLIC" : "PRIVATE") + "; Telegram commands and dashboard are active.");
  });

process.on("beforeExit", () => { if (pool) pool.end().catch(() => {}); });
