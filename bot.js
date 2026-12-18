require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");
const { Connection, PublicKey, LAMPORTS_PER_SOL, VersionedTransaction, Keypair } = require("@solana/web3.js");
const bs58 = require("bs58");
const { Pool } = require("pg");

const token = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
const mint = (process.env.TOKEN_MINT || "3Xev8Kqzs32LjETGMXBjRQUnJgChXvA5fzbvApSzpump").trim();
if (!token || !chatId) throw new Error("Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Railway variables.");
if (!/^\d+$/.test(String(chatId))) throw new Error("TELEGRAM_CHAT_ID must be the numeric chat ID.");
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
  aggressive: { label: "🔥 Aggressive", size: "0.30 SOL", interval: "5–20s" },
  normal: { label: "⚡ Normal", size: "0.17 SOL", interval: "8–45s" },
  stealth: { label: "👻 Stealth", size: "0.09 SOL", interval: "30–120s" }
};
const state = { running:false, tradingHalted:true, strategy:"normal", started:0, cycles:0, errors:0, lastUpdated:null, alert:null, alertActive:false };
const pendingOrders = new Map();
let marketCache = { at:0, pair:null };

function authorized(id) { return String(id) === String(chatId); }
async function initSettings() {
  if (!pool) { console.warn("DATABASE_URL not set; settings and alerts will be temporary."); return; }
  await pool.query("CREATE TABLE IF NOT EXISTS bot_trade_limits (id TEXT PRIMARY KEY, day DATE NOT NULL, spent_lamports BIGINT NOT NULL DEFAULT 0)");
  await pool.query("CREATE TABLE IF NOT EXISTS bot_settings (id TEXT PRIMARY KEY, strategy TEXT NOT NULL DEFAULT 'normal', price_alert JSONB, alert_active BOOLEAN NOT NULL DEFAULT FALSE, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  const result = await pool.query("SELECT strategy, price_alert, alert_active FROM bot_settings WHERE id=$1", [String(chatId)]);
  if (result.rowCount) {
    const row = result.rows[0];
    if (profiles[row.strategy]) state.strategy = row.strategy;
    state.alert = row.price_alert;
    state.alertActive = row.alert_active;
  } else {
    await pool.query("INSERT INTO bot_settings (id,strategy) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING", [String(chatId),state.strategy]);
  }
}
async function saveSettings() {
  if (!pool) return;
  await pool.query(
    "INSERT INTO bot_settings (id,strategy,price_alert,alert_active,updated_at) VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT (id) DO UPDATE SET strategy=EXCLUDED.strategy, price_alert=EXCLUDED.price_alert, alert_active=EXCLUDED.alert_active, updated_at=NOW()",
    [String(chatId),state.strategy,state.alert ? JSON.stringify(state.alert) : null,state.alertActive]
  );
}
function moneyPrice(n) { return "$" + Number(n).toPrecision(8); }
async function priceAlertCheck() {
  if (!state.alert) return;
  try {
    const pair = await market();
    const price = Number(pair?.priceUsd);
    if (!Number.isFinite(price) || price <= 0) return;
    const hit = state.alert.direction === "above" ? price >= state.alert.price : price <= state.alert.price;
    if (hit && !state.alertActive) {
      state.alertActive = true;
      await saveSettings();
      await bot.sendMessage(chatId,"🔔 PRICE ALERT TRIGGERED\n"+(pair?.baseToken?.symbol || "Token")+" is "+state.alert.direction+" "+moneyPrice(state.alert.price)+".\nCurrent price: "+moneyPrice(price)+"\nAlert remains set; it will notify again only after price moves back across the threshold and crosses it again.");
    } else if (!hit && state.alertActive) {
      state.alertActive = false;
      await saveSettings();
    }
  } catch(e) { state.errors++; console.error("Price alert check failed:",e.message); }
}
async function setPriceAlert(msg) {
  if (!authorized(msg.chat.id)) return;
  const parts = String(msg.text || "").trim().split(/\\s+/);
  const direction = (parts[1] || "").toLowerCase();
  const price = Number(parts[2]);
  if (!["above","below"].includes(direction) || !Number.isFinite(price) || price <= 0) {
    return reply(msg.chat.id,"Usage: /alert above 0.00001\nOr: /alert below 0.00001");
  }
  state.alert = { direction, price };
  state.alertActive = false;
  try { await saveSettings(); } catch(e) { state.errors++; console.error("Saving alert:",e.message); }
  return reply(msg.chat.id,"🔔 Price alert saved: notify when price moves "+direction+" "+moneyPrice(price)+".\nChecks run about once per minute. No trades are placed.");
}
function activeWindow() {
  const h = new Date().getUTCHours();
  return schedule.some(([a,b]) => h >= a && h < b);
}
function scheduleText() {
  return schedule.map(([a,b]) => "🕒 " + String(a).padStart(2,"0") + ":00 – " + String(b).padStart(2,"0") + " UTC").join("\n");
}
function keyboard() {
  return { reply_markup:{ inline_keyboard:[
    [{text:"▶️ Start",callback_data:"start"},{text:"⏹ Stop",callback_data:"stop"}],
    [{text:"📊 Stats",callback_data:"stats"},{text:"🎯 Strategy",callback_data:"strategy"}],
    [{text:"👛 Wallet & Deposit",callback_data:"wallet"},{text:"⚙️ Schedule",callback_data:"schedule"}],
    [{text:"🔄 Refresh",callback_data:"refresh"},{text:"📈 Price & Balance",callback_data:"price"}],
    [{text:"♻️ Recycle SOL",callback_data:"recycle"}],
    [{text:"🛑 HALT TRADING",callback_data:"halt"}]
  ]}};
}
async function market() {
  if (Date.now() - marketCache.at < 30000) return marketCache.pair;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch("https://api.dexscreener.com/latest/dex/tokens/" + encodeURIComponent(mint), { signal:controller.signal });
    if (!res.ok) throw new Error("Market-data service returned HTTP " + res.status);
    const data = await res.json();
    const pairs = (data.pairs || []).filter(x => x.chainId === "solana");
    pairs.sort((a,b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
    marketCache = { at:Date.now(), pair:pairs[0] || null };
    return marketCache.pair;
  } finally { clearTimeout(timeout); }
}
async function balances() {
  if (!owner) return { sol:"Not configured", token:"Not configured" };
  const [lamports, accounts] = await Promise.all([
    connection.getBalance(owner, "confirmed"),
    connection.getParsedTokenAccountsByOwner(owner, { mint:tokenMint }, "confirmed")
  ]);
  let raw = 0n, decimals = 0;
  for (const account of accounts.value) {
    const amount = account.account.data.parsed.info.tokenAmount;
    raw += BigInt(amount.amount);
    decimals = amount.decimals;
  }
  const tokenAmount = Number(raw) / Math.pow(10, decimals);
  return {
    sol:(lamports / LAMPORTS_PER_SOL).toFixed(4) + " SOL",
    token:tokenAmount.toLocaleString("en-US",{maximumFractionDigits:6})
  };
}
function uptime() {
  if (!state.running || !state.started) return "—";
  const m = Math.floor((Date.now()-state.started)/60000);
  return Math.floor(m/60) + "h " + (m%60) + "m";
}

function jupiterHeaders(json=false) {
  const headers = {};
  if (json) headers["Content-Type"] = "application/json";
  if (jupiterApiKey) headers["x-api-key"] = jupiterApiKey;
  return headers;
}
function humanAmount(raw, decimals) {
  return (Number(raw) / Math.pow(10, decimals)).toLocaleString("en-US",{maximumFractionDigits:Math.min(decimals,8)});
}
async function targetTokenDecimalsAndBalance() {
  if (!owner) throw new Error("SOLANA_PUBLIC_KEY is not configured.");
  const accounts = await connection.getParsedTokenAccountsByOwner(owner,{mint:tokenMint},"confirmed");
  let raw = 0n, decimals = null;
  for (const account of accounts.value) {
    const amount = account.account.data.parsed.info.tokenAmount;
    raw += BigInt(amount.amount);
    decimals = amount.decimals;
  }
  if (decimals === null) decimals = 0;
  return {raw,decimals};
}
function parseDecimalUnits(value, decimals) {
  const s = String(value);
  if (!/^\d+(?:\.\d+)?$/.test(s)) throw new Error("Enter a positive decimal amount.");
  const [whole, fraction=""] = s.split(".");
  if (fraction.length > decimals) throw new Error("Too many decimal places for this token.");
  return BigInt(whole) * (10n ** BigInt(decimals)) + BigInt((fraction + "0".repeat(decimals)).slice(0,decimals) || "0");
}
async function dailyBuySpent() {
  if (!pool) throw new Error("Trading requires DATABASE_URL so daily limits persist safely.");
  const result = await pool.query("SELECT spent_lamports FROM bot_trade_limits WHERE id=$1 AND day=CURRENT_DATE",[String(chatId)]);
  return result.rowCount ? BigInt(result.rows[0].spent_lamports) : 0n;
}
async function reserveDailyBuy(lamports) {
  if (!pool) throw new Error("Trading requires DATABASE_URL so daily limits persist safely.");
  const cap = BigInt(Math.floor(maxDailyBuySol * LAMPORTS_PER_SOL));
  const result = await pool.query(
    "INSERT INTO bot_trade_limits (id,day,spent_lamports) VALUES ($1,CURRENT_DATE,$2) ON CONFLICT (id) DO UPDATE SET day=CURRENT_DATE, spent_lamports=CASE WHEN bot_trade_limits.day=CURRENT_DATE THEN bot_trade_limits.spent_lamports + EXCLUDED.spent_lamports ELSE EXCLUDED.spent_lamports END WHERE (CASE WHEN bot_trade_limits.day=CURRENT_DATE THEN bot_trade_limits.spent_lamports ELSE 0 END) + EXCLUDED.spent_lamports <= $3 RETURNING spent_lamports",
    [String(chatId),lamports.toString(),cap.toString()]
  );
  if (!result.rowCount) throw new Error("Daily buy limit reached. No transaction was sent.");
}
async function prepareTrade(msg, side) {
  if (!authorized(msg.chat.id)) return;
  if (state.tradingHalted) return reply(msg.chat.id,"🛑 Trading is halted. Use /resume after reviewing your wallet and limits.");
  if (!signer) return reply(msg.chat.id,"Live trading is not configured. Add SOLANA_PRIVATE_KEY securely in Railway. Never send it in Telegram or chat.");
  if (!owner || !signer.publicKey.equals(owner)) return reply(msg.chat.id,"Trading wallet configuration mismatch. No transaction was created.");
  if (!pool) return reply(msg.chat.id,"Trading is disabled because DATABASE_URL is required for persistent daily spend limits.");
  if (pendingOrders.size) return reply(msg.chat.id,"A trade confirmation is already pending. Confirm or cancel it first.");
  const parts = String(msg.text || "").trim().split(/\s+/);
  const amountText = parts[1];
  if (!amountText || !/^\d+(?:\.\d+)?$/.test(amountText) || Number(amountText) <= 0) {
    return reply(msg.chat.id,side === "buy" ? "Usage: /buy 0.01\nAmount is SOL." : "Usage: /sell 100\nAmount is target tokens.");
  }
  try {
    let inputMint, outputMint, amount, inputDecimals, displayInput, displayOutput;
    if (side === "buy") {
      const sol = Number(amountText);
      if (!Number.isFinite(sol) || sol > maxTradeSol) throw new Error("Per-buy limit is "+maxTradeSol+" SOL.");
      const lamports = BigInt(Math.floor(sol * LAMPORTS_PER_SOL));
      if (lamports <= 0n) throw new Error("Amount is too small.");
      const spent = await dailyBuySpent();
      const dailyCap = BigInt(Math.floor(maxDailyBuySol * LAMPORTS_PER_SOL));
      if (spent + lamports > dailyCap) throw new Error("Daily buy cap: "+maxDailyBuySol+" SOL. Already reserved today: "+(Number(spent)/LAMPORTS_PER_SOL).toFixed(4)+" SOL.");
      inputMint = "So11111111111111111111111111111111111111112";
      outputMint = mint;
      amount = lamports.toString();
      inputDecimals = 9;
      displayInput = sol+" SOL";
      displayOutput = "target token";
    } else {
      const token = Number(amountText);
      if (!Number.isFinite(token) || token <= 0) throw new Error("Enter a valid token amount.");
      const holding = await targetTokenDecimalsAndBalance();
      const units = parseDecimalUnits(amountText,holding.decimals);
      if (units > holding.raw * BigInt(Math.floor(maxSellPercent*100)) / 10000n) {
        throw new Error("Sell limit is "+maxSellPercent+"% of the current token balance per trade.");
      }
      if (units > holding.raw) throw new Error("Insufficient token balance.");
      inputMint = mint;
      outputMint = "So11111111111111111111111111111111111111112";
      amount = units.toString();
      inputDecimals = holding.decimals;
      displayInput = token+" target tokens";
      displayOutput = "SOL";
    }
    const url = jupiterBase + "/order?" + new URLSearchParams({
      inputMint,outputMint,amount,taker:signer.publicKey.toBase58(),
      slippageBps:String(maxSlippageBps),maxSupportedTransactionVersion:"0"
    });
    const response = await fetch(url,{headers:jupiterHeaders(),signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error("Jupiter order request failed (HTTP "+response.status+").");
    const order = await response.json();
    if (!order.transaction || !order.requestId) throw new Error(order.errorMessage || "Jupiter did not return an executable order.");
    const id = require("crypto").randomUUID();
    const expiresAt = Date.now()+25000;
    pendingOrders.set(id,{id,side,order,amount,displayInput,displayOutput,inputDecimals,createdAt:Date.now(),expiresAt});
    const mintInfo = side === "buy" ? await connection.getParsedAccountInfo(tokenMint,"confirmed") : null;
    const outputDecimals = side === "buy" ? mintInfo?.value?.data?.parsed?.info?.decimals : 9;
    if (!Number.isInteger(outputDecimals)) throw new Error("Could not read target token decimals; no order was prepared.");
    const quotedOut = humanAmount(order.outAmount,outputDecimals) + (side === "buy" ? " target tokens (estimated)" : " SOL");
    const msgText = "⚠️ REVIEW TRADE — NO FUNDS MOVED YET\n\nSide: "+side.toUpperCase()+"\nInput: "+displayInput+"\nQuoted output: "+quotedOut+"\nRouter: "+(order.router || "Jupiter")+
      "\nSlippage setting: "+maxSlippageBps+" bps ("+(maxSlippageBps/100)+"%)\nWallet: "+signer.publicKey.toBase58()+
      (side === "buy" ? "\nDaily buy cap: "+maxDailyBuySol+" SOL" : "\nPer-sell cap: "+maxSellPercent+"% of token holdings")+
      "\n\nQuote expires shortly. Confirm only if the amount and route are correct.";
    await bot.sendMessage(msg.chat.id,msgText,{reply_markup:{inline_keyboard:[[
      {text:"✅ Confirm & execute",callback_data:"trade:confirm:"+id},
      {text:"Cancel",callback_data:"trade:cancel:"+id}
    ]]}});
  } catch(e) {
    state.errors++;
    console.error("Trade quote failed:",e.message);
    await reply(msg.chat.id,"Trade not prepared: "+e.message);
  }
}
async function executePendingTrade(chat,id) {
  const pending = pendingOrders.get(id);
  if (!pending) return reply(chat,"This trade is no longer pending. Request a fresh quote.");
  if (Date.now() > pending.expiresAt) {
    pendingOrders.delete(id);
    return reply(chat,"Quote expired. Nothing was signed or sent. Request a fresh quote.");
  }
  if (state.tradingHalted || !signer || !owner || !signer.publicKey.equals(owner)) {
    pendingOrders.delete(id);
    return reply(chat,"Trading is halted or wallet configuration is invalid. Nothing was sent.");
  }
  pendingOrders.delete(id);
  try {
    if (pending.side === "buy") {
      await reserveDailyBuy(pending.amount);
    }
    const tx = VersionedTransaction.deserialize(Buffer.from(pending.order.transaction,"base64"));
    tx.sign([signer]);
    const signedTransaction = Buffer.from(tx.serialize()).toString("base64");
    const response = await fetch(jupiterBase+"/execute",{
      method:"POST",headers:jupiterHeaders(true),
      body:JSON.stringify({signedTransaction,requestId:pending.order.requestId}),
      signal:AbortSignal.timeout(45000)
    });
    const result = await response.json().catch(()=>({}));
    if (!response.ok || result.status !== "Success") {
      throw new Error(result.error || result.errorMessage || "Jupiter execution failed: "+(result.code ?? response.status));
    }
    const signature = result.signature;
    await reply(chat,"✅ SWAP CONFIRMED\nSide: "+pending.side.toUpperCase()+"\nInput: "+pending.displayInput+"\nTransaction: https://solscan.io/tx/"+signature+"\n\nReview the on-chain transaction and wallet balances.");
  } catch(e) {
    state.errors++;
    console.error("Trade execution failed:",e.message);
    await reply(chat,"❌ Swap failed or was not confirmed: "+e.message+"\nCheck the wallet and Solscan before retrying. A reserved daily buy allowance may remain consumed for safety.");
  }
}

async function dashboard() {
  let pair = null, funds = { sol:"Unavailable", token:"Unavailable" };
  try { pair = await market(); } catch(e) { state.errors++; console.error("Market data:",e.message); }
  try { funds = await balances(); } catch(e) { state.errors++; console.error("Wallet data:",e.message); }
  state.cycles++;
  state.lastUpdated = new Date();
  const price = pair?.priceUsd ? "$" + Number(pair.priceUsd).toPrecision(7) : "Unavailable";
  const capValue = pair?.marketCap || pair?.fdv;
  const cap = capValue ? "$" + Number(capValue).toLocaleString("en-US",{maximumFractionDigits:0}) : "Unavailable";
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
    "🎯 Strategy preset: " + p.label,
    "📏 Reference size: " + p.size + " | " + p.interval,
    "⏱ Uptime: " + uptime(),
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
    "Price alert: " + (state.alert ? state.alert.direction+" "+moneyPrice(state.alert.price) : "Not set"),
    signer ? (state.tradingHalted ? "🛑 Trading HALTED" : "Trading: manual only; every swap requires confirmation") : "Trading disabled until SOLANA_PRIVATE_KEY is securely configured."
  ].join("\n");
}
async function show(chat, messageId) {
  const text = await dashboard();
  if (messageId) {
    try {
      return await bot.editMessageText(text,{chat_id:chat,message_id:messageId,...keyboard()});
    } catch(e) {
      if (!String(e.message).includes("message is not modified")) throw e;
      return;
    }
  }
  return bot.sendMessage(chat,text,keyboard());
}
async function reply(chat, text, options) { return bot.sendMessage(chat,text,options || {}); }
async function stats(chat) {
  return reply(chat,"📊 SESSION STATS\nDashboard refreshes: "+state.cycles+"\nData errors: "+state.errors+"\nMonitoring uptime: "+uptime()+"\nLast update: "+(state.lastUpdated ? state.lastUpdated.toISOString() : "Never")+"\nNo trading volume or PnL is reported because this bot does not execute trades.");
}
async function strategyMenu(chat) {
  return reply(chat,"🎯 SELECT STRATEGY\n\n🔥 Aggressive — 0.30 SOL, 5–20s\n⚡ Normal — 0.17 SOL, 8–45s\n👻 Stealth — 0.09 SOL, 30–120s\n\nThese are display-only reference presets.",{reply_markup:{inline_keyboard:[
    [{text:"🔥 Aggressive",callback_data:"set:aggressive"}],
    [{text:"⚡ Normal",callback_data:"set:normal"}],
    [{text:"👻 Stealth",callback_data:"set:stealth"}]
  ]}});
}
async function handleCommand(msg, command) {
  if (!authorized(msg.chat.id)) return;
  const chat = msg.chat.id;
  try {
    if (command === "start" || command === "menu" || command === "dashboard" || command === "refresh" || command === "balance") return await show(chat);
    if (command === "buy" || command === "sell") return await prepareTrade(msg,command);
    if (command === "halt") { state.tradingHalted=true; pendingOrders.clear(); return await reply(chat,"🛑 TRADING HALTED. Pending quotes cancelled. Use /resume after reviewing wallet and limits."); }
    if (command === "resume") { state.tradingHalted=false; return await reply(chat,"Trading unlocked. Every swap still requires a fresh quote and your explicit confirmation."); }
    if (command === "buy" || command === "sell") return await prepareTrade(msg,command);
    if (command === "halt") { state.tradingHalted=true; pendingOrders.clear(); return await reply(chat,"🛑 TRADING HALTED. Pending quotes cancelled. No new swaps can be prepared until /resume."); }
    if (command === "resume") { state.tradingHalted=false; return await reply(chat,"Trading unlocked. Each swap still requires a fresh quote and your explicit confirmation."); }
    if (command === "stop") {
      state.running = false; state.started = 0;
      return await reply(chat,"⏹ Monitoring stopped. No trades were running.",keyboard());
    }
    if (command === "stats") return await stats(chat);
    if (command === "strategy") return await strategyMenu(chat);
    if (command === "schedule") return await reply(chat,"⚙️ UTC SCHEDULE\n\n"+scheduleText()+"\n\nThis schedule is informational; it does not start trading.");
    if (command === "wallet" || command === "deposit") {
      let funds = {sol:"Unavailable",token:"Unavailable"};
      try { funds = await balances(); } catch(e) { state.errors++; }
      return await reply(chat,(owner ? "👛 Public wallet:\n"+owner.toBase58() : "No public wallet configured.")+"\n\nSOL: "+funds.sol+"\nToken: "+funds.token+"\n\nDeposit instructions: verify this address in your own wallet before sending funds. The bot cannot move funds.");
    }
    if (command === "help") return await reply(chat,"Commands:\n/start — dashboard\n/buy 0.01 — prepare SOL buy\n/sell 100 — prepare target-token sell\n/halt — emergency trading stop\n/resume — unlock trading\n/alert above 0.00001 — set price alert\n/alerts — view alerts\n/stop — stop monitoring\n/stats — stats\n/wallet — balances\nEvery swap requires your confirmation; no automated trading.");
  } catch(e) {
    state.errors++;
    console.error("Command failed:",e.message);
    await reply(chat,"Sorry, that request failed. Check the Railway logs and try again.");
  }
}
for (const command of ["start","menu","dashboard","refresh","balance","stop","stats","strategy","wallet","deposit","schedule","alerts","clearalert","help","halt","resume"]) {
  bot.onText(new RegExp("^\\/" + command + "(?:@\\w+)?(?:\\s|$)"), msg => handleCommand(msg,command));
}
bot.onText(/^\/alert(?:@\w+)?(?:\s|$)/, msg => setPriceAlert(msg));
bot.onText(/^\/buy(?:@\w+)?(?:\s|$)/, msg => prepareTrade(msg,"buy"));
bot.onText(/^\/sell(?:@\w+)?(?:\s|$)/, msg => prepareTrade(msg,"sell"));
bot.on("callback_query", async q => {
  const chat = q.message?.chat?.id;
  if (!authorized(chat)) return bot.answerCallbackQuery(q.id,{text:"Unauthorized"});
  const action = q.data || "";
  try {
    if (action === "halt") {
      state.tradingHalted = true;
      pendingOrders.clear();
      await bot.answerCallbackQuery(q.id,{text:"Trading halted"});
      return await reply(chat,"🛑 Trading halted. Pending quotes cancelled. Use /resume to unlock.");
    }
    if (action.startsWith("trade:cancel:")) {
      const id = action.split(":")[2];
      pendingOrders.delete(id);
      await bot.answerCallbackQuery(q.id,{text:"Trade cancelled"});
      return await reply(chat,"Trade cancelled. No transaction was signed or sent.");
    }
    if (action.startsWith("trade:confirm:")) {
      const id = action.split(":")[2];
      await bot.answerCallbackQuery(q.id,{text:"Executing confirmed swap"});
      return await executePendingTrade(chat,id);
    }
    if (action === "start") {
      state.running = true;
      if (!state.started) state.started = Date.now();
      await bot.answerCallbackQuery(q.id,{text:"Monitoring enabled"});
      return await show(chat,q.message.message_id);
    }
    if (action === "stop") {
      state.running = false; state.started = 0;
      await bot.answerCallbackQuery(q.id,{text:"Monitoring stopped"});
      return await show(chat,q.message.message_id);
    }
    if (action === "refresh" || action === "price") {
      await bot.answerCallbackQuery(q.id,{text:"Refreshing data"});
      return await show(chat,q.message.message_id);
    }
    if (action === "stats") {
      await bot.answerCallbackQuery(q.id);
      return await stats(chat);
    }
    if (action === "strategy") {
      await bot.answerCallbackQuery(q.id);
      return await strategyMenu(chat);
    }
    if (action.startsWith("set:")) {
      const key = action.split(":")[1];
      if (!profiles[key]) throw new Error("Unknown strategy preset");
      state.strategy = key;
      await saveSettings();
      await bot.answerCallbackQuery(q.id,{text:"Preset updated"});
      return await show(chat,q.message.message_id);
    }
    if (action === "schedule") {
      await bot.answerCallbackQuery(q.id);
      return await reply(chat,"⚙️ UTC SCHEDULE\n\n"+scheduleText()+"\n\nInformational only.");
    }
    if (action === "wallet" || action === "deposit") return await handleCommand({chat:q.message.chat},"wallet");
    if (action === "recycle") {
      await bot.answerCallbackQuery(q.id);
      return await reply(chat,"♻️ Transfers are disabled. No SOL has been moved.");
    }
    await bot.answerCallbackQuery(q.id,{text:"Unknown action"});
  } catch(e) {
    state.errors++;
    console.error("Button action failed:",e.message);
    await bot.answerCallbackQuery(q.id,{text:"Action failed"}).catch(()=>{});
    await reply(chat,"That action failed. Please try again.");
  }
});
bot.on("polling_error", e => console.error("Telegram polling error:",e.message));
bot.on("error", e => console.error("Telegram bot error:",e.message));
async function shutdown(signal) {
  console.log("Received "+signal+"; stopping Telegram polling.");
  try { await bot.stopPolling(); } catch(e) { console.error("Polling shutdown:",e.message); }
  process.exit(0);
}
process.on("SIGTERM",() => shutdown("SIGTERM"));
process.on("SIGINT",() => shutdown("SIGINT"));
setInterval(priceAlertCheck, 60000);
initSettings().catch(e => console.error("Settings database unavailable; continuing with temporary settings:",e.message)).finally(() => {
  bot.startPolling();
  console.log("Token OS dashboard online; trading is halted by default and requires /resume plus per-swap confirmation.");
});
process.on("beforeExit", () => { if (pool) pool.end().catch(() => {}); });
