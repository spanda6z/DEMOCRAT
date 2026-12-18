require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");
const { Connection, PublicKey, LAMPORTS_PER_SOL } = require("@solana/web3.js");

const token = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
const mint = (process.env.TOKEN_MINT || "3Xev8Kqzs32LjETGMXBjRQUnJgChXvA5fzbvApSzpump").trim();
if (!token || !chatId) throw new Error("Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Railway variables.");
if (!/^\d+$/.test(String(chatId))) throw new Error("TELEGRAM_CHAT_ID must be the numeric chat ID.");
const tokenMint = new PublicKey(mint);
const ownerAddress = (process.env.SOLANA_PUBLIC_KEY || "").trim();
const owner = ownerAddress ? new PublicKey(ownerAddress) : null;

const bot = new TelegramBot(token, { polling: { autoStart: true, params: { timeout: 30 } } });
const connection = new Connection(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com", "confirmed");
const schedule = [[8,12],[14,18],[20,23]];
const profiles = {
  aggressive: { label: "🔥 Aggressive", size: "0.30 SOL", interval: "5–20s" },
  normal: { label: "⚡ Normal", size: "0.17 SOL", interval: "8–45s" },
  stealth: { label: "👻 Stealth", size: "0.09 SOL", interval: "30–120s" }
};
const state = { running:false, strategy:"normal", started:0, cycles:0, errors:0, lastUpdated:null };
let marketCache = { at:0, pair:null };

function authorized(id) { return String(id) === String(chatId); }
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
    [{text:"♻️ Recycle SOL",callback_data:"recycle"}]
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
    "Monitoring only — no trades or transfers are executed."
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
    if (command === "help") return await reply(chat,"Commands:\n/start — dashboard\n/menu — main menu\n/dashboard — dashboard\n/refresh — refresh data\n/stats — session stats\n/strategy — choose display preset\n/wallet — wallet balances\n/deposit — show public address\n/schedule — UTC schedule\n/stop — stop monitoring\n\nMonitoring only; no trades or transfers.");
  } catch(e) {
    state.errors++;
    console.error("Command failed:",e.message);
    await reply(chat,"Sorry, that request failed. Check the Railway logs and try again.");
  }
}
for (const command of ["start","menu","dashboard","refresh","balance","stop","stats","strategy","wallet","deposit","schedule","help"]) {
  bot.onText(new RegExp("^\\/" + command + "(?:@\\w+)?(?:\\s|$)"), msg => handleCommand(msg,command));
}
bot.on("callback_query", async q => {
  const chat = q.message?.chat?.id;
  if (!authorized(chat)) return bot.answerCallbackQuery(q.id,{text:"Unauthorized"});
  const action = q.data || "";
  try {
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
console.log("Token OS dashboard online; monitoring starts only when Start is pressed.");
