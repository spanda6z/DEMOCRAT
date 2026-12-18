require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");
const { Connection, PublicKey, LAMPORTS_PER_SOL } = require("@solana/web3.js");

const token = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
const mint = process.env.TOKEN_MINT || "3Xev8Kqzs32LjETGMXBjRQUnJgChXvA5fzbvApSzpump";
if (!token || !chatId) throw new Error("Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env");

const bot = new TelegramBot(token, { polling: true });
const connection = new Connection(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com", "confirmed");
const schedule = [[8,12],[14,18],[20,23]];
const profiles = {
  aggressive: { label: "🔥 Aggressive", size: "0.08 SOL", interval: "5–20s" },
  normal: { label: "⚡ Normal", size: "0.05 SOL", interval: "8–45s" },
  stealth: { label: "👻 Stealth", size: "0.02 SOL", interval: "30–120s" }
};
const state = { running:false, strategy:"normal", started:0, cycles:0, errors:0 };

function address() { return (process.env.SOLANA_PUBLIC_KEY || "").trim(); }
function activeWindow() {
  const h = new Date().getUTCHours();
  return schedule.some(([a,b]) => h >= a && h < b);
}
function scheduleText() {
  return schedule.map(([a,b]) => "🕒 " + String(a).padStart(2,"0") + ":00 – " + String(b).padStart(2,"0") + ":00 UTC").join("\n");
}
function keyboard() {
  return { reply_markup:{ inline_keyboard:[
    [{text:"▶️ Start",callback_data:"start"},{text:"⏹ Stop",callback_data:"stop"}],
    [{text:"📊 Stats",callback_data:"stats"},{text:"💳 Deposit",callback_data:"deposit"}],
    [{text:"🎯 Strategy",callback_data:"strategy"},{text:"♻️ Recycle SOL",callback_data:"recycle"}],
    [{text:"👛 Wallet",callback_data:"wallet"},{text:"⚙️ Schedule",callback_data:"schedule"}],
    [{text:"🔄 Refresh Dashboard",callback_data:"refresh"}],
    [{text:"📈 Price & Balance",callback_data:"price"}]
  ]}};
}
async function market() {
  const res = await fetch("https://api.dexscreener.com/latest/dex/tokens/" + encodeURIComponent(mint));
  if (!res.ok) throw new Error("DexScreener HTTP " + res.status);
  const data = await res.json();
  const pairs = (data.pairs || []).filter(x => x.chainId === "solana");
  pairs.sort((a,b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
  return pairs[0] || null;
}
async function solBalance() {
  const a = address();
  if (!a) return "Not configured";
  const lamports = await connection.getBalance(new PublicKey(a), "confirmed");
  return (lamports / LAMPORTS_PER_SOL).toFixed(4) + " SOL";
}
function uptime() {
  if (!state.running) return "—";
  const m = Math.floor((Date.now()-state.started)/60000);
  return Math.floor(m/60) + "h " + (m%60) + "m";
}
async function dashboard() {
  let pair = null, balance = "Unavailable";
  try { pair = await market(); } catch(e) { state.errors++; }
  try { balance = await solBalance(); } catch(e) { state.errors++; }
  state.cycles++;
  const price = pair?.priceUsd ? "$" + Number(pair.priceUsd).toPrecision(7) : "Unavailable";
  const capValue = pair?.marketCap || pair?.fdv;
  const cap = capValue ? "$" + Number(capValue).toLocaleString("en-US",{maximumFractionDigits:0}) : "Unavailable";
  const p = profiles[state.strategy];
  return [
    "🖥 PRIVATE VOLUME DASHBOARD",
    "━━━━━━━━━━━━━━━━━━",
    "🪙 Token: " + (pair?.baseToken?.symbol || "Token"),
    "📄 CA: " + mint,
    "💵 Price: " + price,
    "📊 MCap: " + cap,
    "💰 SOL Balance: " + balance,
    "🪙 Token Balance: Not configured",
    "━━━━━━━━━━━━━━━━━━",
    "📡 STATUS",
    state.running ? "🟢 Monitoring" : "⚫ Stopped",
    "🎯 Strategy: " + p.label,
    "👛 Wallets: 1 public address (monitoring only)",
    "⏱ Uptime: " + uptime(),
    "━━━━━━━━━━━━━━━━━━",
    "📊 SESSION STATS",
    "🔄 Refresh cycles: " + state.cycles,
    "❌ Data errors: " + state.errors,
    "━━━━━━━━━━━━━━━━━━",
    "⏰ SCHEDULE (UTC)",
    scheduleText(),
    "Next: " + (activeWindow() ? "Active now" : "Outside active window"),
    "",
    "Updated: " + new Date().toISOString(),
    "Monitoring only — no trades are executed."
  ].join("\n");
}
async function send(chat) { return bot.sendMessage(chat, await dashboard(), keyboard()); }
bot.onText(/\/(start|menu|dashboard)/, async msg => {
  if (String(msg.chat.id) !== String(chatId)) return;
  try { await send(msg.chat.id); } catch(e) { bot.sendMessage(msg.chat.id,"Dashboard error: "+e.message); }
});
bot.on("callback_query", async q => {
  if (String(q.message.chat.id) !== String(chatId)) return bot.answerCallbackQuery(q.id,{text:"Unauthorized"});
  const a = q.data, chat = q.message.chat.id;
  try {
    if (a === "start") { state.running=true; state.started=Date.now(); }
    if (a === "stop") { state.running=false; state.started=0; }
    if (a === "refresh" || a === "price") { await bot.answerCallbackQuery(q.id); return send(chat); }
    if (a === "stats") {
      await bot.answerCallbackQuery(q.id);
      return bot.sendMessage(chat,"📊 SESSION STATS\nRefresh cycles: "+state.cycles+"\nData errors: "+state.errors+"\nUptime: "+uptime()+"\nNo trading volume or PnL is claimed because this bot does not execute trades.");
    }
    if (a === "schedule") {
      await bot.answerCallbackQuery(q.id);
      return bot.sendMessage(chat,"⚙️ ACTIVE SCHEDULE\n\n"+scheduleText()+"\n\nStatus: "+(activeWindow()?"🟢 In active window":"⚫ Outside active window")+"\nEdit schedule array in bot.js to change.");
    }
    if (a === "strategy") {
      await bot.answerCallbackQuery(q.id);
      return bot.sendMessage(chat,"🎯 SELECT STRATEGY\n\n🔥 Aggressive — 0.08 SOL, 5–20s\n⚡ Normal — 0.05 SOL, 8–45s\n👻 Stealth — 0.02 SOL, 30–120s\n\nChoose a preset:",{reply_markup:{inline_keyboard:[
        [{text:"🔥 Aggressive",callback_data:"set:aggressive"}],
        [{text:"⚡ Normal",callback_data:"set:normal"}],
        [{text:"👻 Stealth",callback_data:"set:stealth"}]
      ]}});
    }
    if (a.startsWith("set:")) {
      const key=a.split(":")[1]; if(profiles[key]) state.strategy=key;
      await bot.answerCallbackQuery(q.id,{text:"Preset updated"});
      return bot.sendMessage(chat,"Strategy set to "+profiles[state.strategy].label+"\nTrade-size/interval values are reference presets only; no automated trades are placed.");
    }
    if (a === "wallet" || a === "deposit") {
      await bot.answerCallbackQuery(q.id);
      return bot.sendMessage(chat,address() ? "👛 Wallet address:\n"+address()+"\n\nThis dashboard only displays the public address and SOL balance." : "No wallet address configured. Set SOLANA_PUBLIC_KEY in .env.");
    }
    if (a === "recycle") {
      await bot.answerCallbackQuery(q.id);
      return bot.sendMessage(chat,"♻️ SOL transfers are disabled in this monitoring dashboard. No funds have been moved.");
    }
    await bot.answerCallbackQuery(q.id);
    return send(chat);
  } catch(e) {
    state.errors++;
    await bot.answerCallbackQuery(q.id,{text:"Action failed"}).catch(()=>{});
    bot.sendMessage(chat,"Error: "+e.message);
  }
});
setInterval(async () => {\n  if (!state.running || !activeWindow()) return;\n  try { await send(chatId); } catch (e) { state.errors++; console.error("Scheduled dashboard refresh failed:", e.message); }\n}, 5 * 60 * 1000);\n\nbot.on("polling_error", e => console.error("Telegram polling error:",e.message));
console.log("Token OS dashboard online; monitoring starts only when Start is pressed.");
