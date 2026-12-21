// Máy chủ AI + ví Token riêng cho Mini App ASTRAL AI (Cloudflare Worker + D1, miễn phí).
// Secret cần thêm trong Settings -> Variables and Secrets:
//   FOSTA_KEY    = key Fosta (Claude Opus 5.5 + GPT-6.3 Astra)
//   OPENAI_KEY   = key OpenAI chính hãng (ChatGPT Limited 6.3)
//   BOT_TOKEN    = token bot Telegram (xác thực initData Mini App)
//   ADMIN_SECRET = chuỗi bí mật dài tự đặt (quản trị ví Token)
//   GROQ_KEY     = (tùy chọn) key Groq free cho mức Rất cao trả lời ngay
//   FREEPI_KEY   = key Freepi (DeepSeek V4.1 Flash, mô hình DeepSeek duy nhất
//                  Freepi hiện có theo GET /v1/models)
//   HUPSMS_KEY   = API Key HupSMS (thuê số trong Mini App, trừ ví VND)
//   VIOTP_KEY    = token API ViOTP (dự phòng khi chưa có HUPSMS_KEY)
//   SEPAY_TOKEN  = token API SePay (kiểm tra nạp tiền tự động)
//   MARKUP_PERCENT = (tùy chọn, không phải secret) % lợi nhuận dự phòng;
//                    bot đồng bộ markup/flash sale thật vào bảng meta D1
//                    qua POST /admin/pricing, meta có thì ưu tiên meta,
//                    không thì biến này, không nữa thì mặc định 55.
// Binding D1 tên DB gắn vào database thueso-db. Xem WORKER_SETUP.md.
// Không có DB/BOT_TOKEN thì chat chạy như cũ, không trừ Token.
const MODELS = {
  claude: { url: "https://codex.fosta.app/v1/chat/completions",
            model: "claude-opus-5-5", key: "FOSTA_KEY" },
  gpt: { url: "https://codex.fosta.app/v1/chat/completions",
         model: "gpt-6.3-astra", key: "FOSTA_KEY" },
  limited: { url: "https://api.openai.com/v1/chat/completions",
             model: "gpt-4o-mini", key: "OPENAI_KEY" },
  deepseek: { url: "https://inference.freepi.ai/v1/chat/completions",
              model: "deepseek-v4.1-flash", key: "FREEPI_KEY" },
};
const GROQ = { url: "https://api.groq.com/openai/v1/chat/completions",
               model: "openai/gpt-oss-120b", key: "GROQ_KEY" };
const WELCOME_TOKENS = 5000;
const CORS = {
  "Access-Control-Allow-Origin": "https://rhjllp.github.io",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Secret",
  "Content-Type": "application/json",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: CORS });
const nowSec = () => Math.floor(Date.now() / 1000);

/* ---------- Xác thực Telegram WebApp initData ---------- */
async function hmac(keyBytes, msg) {
  const key = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(msg)));
}
const toHex = bytes => [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length)
    return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
// Hàm thuần để test bằng node: trả {uid, name} nếu hợp lệ, null nếu sai.
export async function verifyInitData(initData, botToken, now = nowSec()) {
  if (!initData || !botToken || typeof initData !== "string") return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || now - authDate > 86400 || authDate - now > 300) return null;
  const check = [...params.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => k + "=" + v).join("\n");
  const secret = await hmac(new TextEncoder().encode("WebAppData"), botToken);
  const computed = toHex(await hmac(secret, check));
  if (!safeEqual(computed, hash.toLowerCase())) return null;
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { return null; }
  if (!user || user.id === undefined || user.id === null) return null;
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ")
    || user.username || "";
  return { uid: String(user.id), name };
}

/* ---------- D1: bảng, người dùng, giao dịch ---------- */
let tablesReady = false;
async function ensureTables(db) {
  if (tablesReady) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS users (uid TEXT PRIMARY KEY, " +
      "name TEXT, balance INTEGER NOT NULL DEFAULT 0, " +
      "total_used INTEGER NOT NULL DEFAULT 0, created_at INTEGER)"),
    db.prepare("CREATE TABLE IF NOT EXISTS transactions (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, amount INTEGER, " +
      "kind TEXT, reason TEXT, balance_after INTEGER, created_at INTEGER)"),
    db.prepare("CREATE TABLE IF NOT EXISTS gift_codes (code TEXT PRIMARY KEY, " +
      "amount INTEGER, max_uses INTEGER, used_count INTEGER NOT NULL DEFAULT 0, " +
      "expires_at INTEGER, active INTEGER NOT NULL DEFAULT 1)"),
    db.prepare("CREATE TABLE IF NOT EXISTS gift_redemptions (code TEXT, " +
      "uid TEXT, created_at INTEGER, PRIMARY KEY (code, uid))"),
    db.prepare("CREATE TABLE IF NOT EXISTS vnd_wallets (uid TEXT PRIMARY KEY, " +
      "balance INTEGER NOT NULL DEFAULT 0, updated_at INTEGER)"),
    db.prepare("CREATE TABLE IF NOT EXISTS vnd_transactions (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, amount INTEGER, " +
      "kind TEXT, reason TEXT, balance_after INTEGER, created_at INTEGER)"),
    db.prepare("CREATE TABLE IF NOT EXISTS rentals (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, viotp_id TEXT, " +
      "service_id INTEGER, service TEXT, phone TEXT, phone_local TEXT, " +
      "code TEXT, status TEXT, paid INTEGER, " +
      "refunded INTEGER NOT NULL DEFAULT 0, created_at INTEGER)"),
    db.prepare("CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, " +
      "uid TEXT, product_id TEXT, product_name TEXT, price INTEGER, " +
      "qty INTEGER, delivered TEXT, status TEXT, created_at INTEGER)"),
    db.prepare("CREATE TABLE IF NOT EXISTS sepay_seen (tx_id TEXT PRIMARY KEY, " +
      "created_at INTEGER)"),
    db.prepare("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)"),
  ]);
  tablesReady = true;
}
async function ensureUser(db, uid, name, env) {
  await ensureTables(db);
  const ins = await db.prepare(
    "INSERT OR IGNORE INTO users (uid, name, balance, total_used, created_at) " +
    "VALUES (?, ?, ?, 0, ?)").bind(uid, name || "", WELCOME_TOKENS, nowSec()).run();
  if (ins.meta && ins.meta.changes > 0) {
    await db.prepare(
      "INSERT INTO transactions (uid, amount, kind, reason, balance_after, created_at) " +
      "VALUES (?, ?, 'welcome', ?, ?, ?)")
      .bind(uid, WELCOME_TOKENS, "Token chào mừng", WELCOME_TOKENS, nowSec()).run();
    if (env && String(uid) !== "9178696952")
      await notifyAdmin(env, "👤 Có khách mới " +
        (String(uid).startsWith("discord:") ? "Discord" : "vào app") +
        "! ID " + uid + (name ? " (" + name + ")" : "") + ".");
  } else if (name) {
    await db.prepare("UPDATE users SET name = ? WHERE uid = ?")
      .bind(name, uid).run();
  }
  return db.prepare("SELECT uid, name, balance, total_used FROM users WHERE uid = ?")
    .bind(uid).first();
}
async function addTx(db, uid, amount, kind, reason, balanceAfter) {
  await db.prepare(
    "INSERT INTO transactions (uid, amount, kind, reason, balance_after, created_at) " +
    "VALUES (?, ?, ?, ?, ?, ?)")
    .bind(uid, amount, kind, String(reason || "").slice(0, 200), balanceAfter, nowSec()).run();
}
async function authUser(env, body, request) {
  if (!env.DB) return { error: "wallet_not_configured", status: 501 };
  // Bot Discord chạy trên máy chủ shop gọi bằng ADMIN_SECRET; uid tách
  // hẳn khỏi Telegram bằng tiền tố discord: để ví không lẫn nhau.
  if (request && isAdmin(request, env) && body && body.platform === "discord") {
    const discordId = String(body.discord_id || "").trim();
    if (!/^\d{5,25}$/.test(discordId))
      return { error: "bad_discord_id", status: 400 };
    const user = await ensureUser(env.DB, "discord:" + discordId,
      String(body.name || "").slice(0, 80), env);
    return { user };
  }
  if (!env.BOT_TOKEN) return { error: "wallet_not_configured", status: 501 };
  const u = await verifyInitData(body && body.initData, env.BOT_TOKEN);
  if (!u) return { error: "invalid_init_data", status: 401 };
  const user = await ensureUser(env.DB, u.uid, u.name, env);
  return { user };
}

/* ---------- Chat AI + trừ Token ---------- */
async function callModel(cfg, env, messages, maxTokens, isLimited) {
  const payload = { model: cfg.model, stream: false, messages, max_tokens: maxTokens };
  if (isLimited) { payload.max_completion_tokens = maxTokens; delete payload.max_tokens; }
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: { "Content-Type": "application/json",
               "Authorization": "Bearer " + (env[cfg.key] || env[cfg.key.replace("O","0")]) },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  const reply = data?.choices?.[0]?.message?.content?.trim();
  if (!res.ok || !reply) return null;
  // Freepi có thể đòi đồng ý điều khoản: không tự đồng ý thay người dùng.
  const low = reply.toLowerCase();
  if (cfg.key === "FREEPI_KEY" && ((low.includes("i agree") &&
      /reply|type|send|terms|consent/.test(low)) ||
      low.includes("consent required") || low.includes("accept the terms")))
    return null;
  return reply;
}
async function handleChat(request, env, body) {
  const prompt = String(body.prompt || "").slice(0, 6000);
  if (!prompt) return json({ error: "empty" }, 400);
  const system = String(body.system || "").slice(0, 2000);
  const history = (Array.isArray(body.history) ? body.history : []).slice(-12);
  const maxTokens = Math.min(3000, Math.max(1, Number(body.max_tokens) || 1000));
  // Hệ số Token theo mức suy nghĩ: Cao x2, Rất cao x5 (tốn gấp 5 lần).
  const LEVEL_MULT = { 0: 1, 1: 1, 2: 2, 3: 5,
                       instant: 1, medium: 1, high: 2, xhigh: 5 };
  const tokenMult = LEVEL_MULT[body.level] || 1;

  // Ví Token chỉ bật khi có initData + DB + BOT_TOKEN; còn lại chạy như cũ.
  let walletUser = null;
  const inputChars = prompt.length + system.length +
    history.reduce((s, h) => s + String(h.text || "").length, 0);
  if ((body.initData || body.platform === "discord") && env.DB &&
      (env.BOT_TOKEN || isAdmin(request, env))) {
    const auth = await authUser(env, body, request);
    if (auth.error) return json({ error: auth.error }, auth.status);
    walletUser = auth.user;
    const estimate = (Math.ceil(inputChars / 4) + maxTokens) * tokenMult;
    if (walletUser.balance < estimate)
      return json({ error: "insufficient_tokens", balance: walletUser.balance,
                    estimate, token_multiplier: tokenMult }, 402);
  }

  const messages = [{ role: "system", content: system }];
  for (const h of history)
    messages.push({ role: h.role === "me" ? "user" : "assistant",
                    content: String(h.text || "").slice(0, 4000) });
  const hasImage = typeof body.image === "string" && body.image.startsWith("data:image/");
  if (hasImage)
    messages.push({ role: "user", content: [
      { type: "text", text: prompt },
      { type: "image_url", image_url: { url: body.image } },
    ]});
  else messages.push({ role: "user", content: prompt });

  let cfg = MODELS[body.model] || MODELS.claude;
  // DeepSeek text-only: gửi ảnh thì chạy Claude (đọc ảnh) thay thế.
  if (body.model === "deepseek" && hasImage) cfg = MODELS.claude;
  const groqFast = (body.level === 3 || body.level === "xhigh") &&
    !hasImage && env.GROQ_KEY;
  if (body.model === "deepseek" && !hasImage && !groqFast && !env.FREEPI_KEY)
    return json({ error: "freepi_not_configured" }, 501);
  let reply = null;
  // Rất cao = trả lời ngay: Groq siêu nhanh trước nếu có GROQ_KEY (không ảnh).
  if (groqFast)
    reply = await callModel(GROQ, env, messages, Math.min(1500, maxTokens), false)
      .catch(() => null);
  if (!reply)
    reply = await callModel(cfg, env, messages, maxTokens, body.model === "limited")
      .catch(() => null);
  if (!reply) return json({ error: "upstream" }, 502);

  if (!walletUser) return json({ reply });
  let used = Math.max(1, Math.ceil(inputChars / 4) + Math.ceil(reply.length / 4)) * tokenMult;
  let upd = await env.DB.prepare(
    "UPDATE users SET balance = balance - ?, total_used = total_used + ? " +
    "WHERE uid = ? AND balance >= ?")
    .bind(used, used, walletUser.uid, used).run();
  if (!upd.meta || upd.meta.changes === 0) {
    // Số dư đổi giữa chừng: trừ phần còn lại, không cho âm.
    const cur = await env.DB.prepare("SELECT balance FROM users WHERE uid = ?")
      .bind(walletUser.uid).first();
    used = Math.max(0, cur ? cur.balance : 0);
    if (used > 0)
      await env.DB.prepare(
        "UPDATE users SET balance = balance - ?, total_used = total_used + ? WHERE uid = ?")
        .bind(used, used, walletUser.uid).run();
  }
  const after = await env.DB.prepare("SELECT balance FROM users WHERE uid = ?")
    .bind(walletUser.uid).first();
  const balance = after ? after.balance : 0;
  await addTx(env.DB, walletUser.uid, -used, "chat",
              String(body.model || "claude") +
                (tokenMult > 1 ? " x" + tokenMult + " Token" : ""), balance);
  return json({ reply, balance, used_tokens: used, token_multiplier: tokenMult });
}

/* ---------- Ví + gift code ---------- */
async function handleWallet(env, body, request) {
  const auth = await authUser(env, body, request);
  if (auth.error) return json({ error: auth.error }, auth.status);
  const txs = await env.DB.prepare(
    "SELECT amount, kind, reason, balance_after, created_at FROM transactions " +
    "WHERE uid = ? ORDER BY id DESC LIMIT 20").bind(auth.user.uid).all();
  return json({ uid: auth.user.uid, name: auth.user.name,
                balance: auth.user.balance, total_used: auth.user.total_used,
                transactions: txs.results || [] });
}
async function handleGiftRedeem(env, body, request) {
  const auth = await authUser(env, body, request);
  if (auth.error) return json({ error: auth.error }, auth.status);
  const code = String(body.code || "").trim().toUpperCase();
  if (!code) return json({ error: "gift_empty" }, 400);
  const gift = await env.DB.prepare("SELECT * FROM gift_codes WHERE code = ?")
    .bind(code).first();
  if (!gift || !gift.active) return json({ error: "gift_not_found" }, 404);
  const seen = await env.DB.prepare(
    "SELECT code FROM gift_redemptions WHERE code = ? AND uid = ?")
    .bind(code, auth.user.uid).first();
  if (seen) return json({ error: "gift_already_used" }, 409);
  if (gift.expires_at && gift.expires_at < nowSec())
    return json({ error: "gift_expired" }, 410);
  if (gift.max_uses > 0 && gift.used_count >= gift.max_uses)
    return json({ error: "gift_exhausted" }, 410);
  // Ghi nhận lượt dùng trước (khóa chính chống dùng trùng), rồi tăng đếm nguyên tử.
  try {
    await env.DB.prepare(
      "INSERT INTO gift_redemptions (code, uid, created_at) VALUES (?, ?, ?)")
      .bind(code, auth.user.uid, nowSec()).run();
  } catch { return json({ error: "gift_already_used" }, 409); }
  const upd = await env.DB.prepare(
    "UPDATE gift_codes SET used_count = used_count + 1 WHERE code = ? AND active = 1 " +
    "AND (max_uses = 0 OR used_count < max_uses) " +
    "AND (expires_at = 0 OR expires_at >= ?)")
    .bind(code, nowSec()).run();
  if (!upd.meta || upd.meta.changes === 0) {
    await env.DB.prepare("DELETE FROM gift_redemptions WHERE code = ? AND uid = ?")
      .bind(code, auth.user.uid).run();
    return json({ error: "gift_exhausted" }, 410);
  }
  await env.DB.prepare("UPDATE users SET balance = balance + ? WHERE uid = ?")
    .bind(gift.amount, auth.user.uid).run();
  const after = await env.DB.prepare("SELECT balance FROM users WHERE uid = ?")
    .bind(auth.user.uid).first();
  const balance = after ? after.balance : auth.user.balance + gift.amount;
  await addTx(env.DB, auth.user.uid, gift.amount, "gift", code, balance);
  return json({ ok: true, amount: gift.amount, balance });
}

/* ---------- Ví tiền VND + thuê số + nạp SePay + mua hàng ---------- */
async function ensureVnd(db, uid) {
  await ensureTables(db);
  await db.prepare(
    "INSERT OR IGNORE INTO vnd_wallets (uid, balance, updated_at) VALUES (?, 0, ?)")
    .bind(uid, nowSec()).run();
  return db.prepare("SELECT uid, balance FROM vnd_wallets WHERE uid = ?")
    .bind(uid).first();
}
async function addVndTx(db, uid, amount, kind, reason, balanceAfter) {
  await db.prepare(
    "INSERT INTO vnd_transactions (uid, amount, kind, reason, balance_after, created_at) " +
    "VALUES (?, ?, ?, ?, ?, ?)")
    .bind(uid, amount, kind, String(reason || "").slice(0, 200), balanceAfter, nowSec()).run();
}
async function vndBalance(db, uid) {
  const w = await ensureVnd(db, uid);
  return w ? w.balance : 0;
}
// Cộng/trừ VND nguyên tử; trừ quá số dư trả null (không âm).
async function changeVnd(db, uid, amount, kind, reason) {
  await ensureVnd(db, uid);
  const upd = amount >= 0
    ? await db.prepare(
        "UPDATE vnd_wallets SET balance = balance + ?, updated_at = ? WHERE uid = ?")
        .bind(amount, nowSec(), uid).run()
    : await db.prepare(
        "UPDATE vnd_wallets SET balance = balance + ?, updated_at = ? " +
        "WHERE uid = ? AND balance >= ?")
        .bind(amount, nowSec(), uid, -amount).run();
  if (!upd.meta || upd.meta.changes === 0) return null;
  const balance = await vndBalance(db, uid);
  await addVndTx(db, uid, amount, kind, reason, balance);
  return balance;
}
// Giá bán đồng bộ từ bot: meta D1 (markup_percent/flash_sale) ưu tiên,
// không có thì env.MARKUP_PERCENT, không nữa thì 55.
function validMarkup(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 500 ? n : null;
}
function activeFlashSale(fs) {
  if (!fs || typeof fs !== "object") return null;
  const discount = Number(fs.discount_percent);
  const until = Number(fs.until);
  if (!Number.isFinite(discount) || discount <= 0 || discount > 100 ||
      !Number.isFinite(until) || until <= nowSec()) return null;
  return { discount_percent: discount, until };
}
async function getPricing(env) {
  let markup = validMarkup(env.MARKUP_PERCENT);
  let flashSale = null;
  if (env.DB) {
    await ensureTables(env.DB);
    const rows = await env.DB.prepare(
      "SELECT key, value FROM meta WHERE key IN ('markup_percent', 'flash_sale')")
      .all();
    for (const row of rows.results || []) {
      if (row.key === "markup_percent") {
        const v = validMarkup(row.value);
        if (v !== null) markup = v;
      } else if (row.key === "flash_sale") {
        try { flashSale = activeFlashSale(JSON.parse(row.value)); }
        catch { flashSale = null; }
      }
    }
  }
  return { markup_percent: markup === null ? 55 : markup,
           flash_sale: flashSale };
}
// Như bot: giá gốc + markup, trừ flash sale trên giá sau markup,
// làm tròn lên tới 100đ.
function sellPrice(pricing, cost, id) {
  let raw = Number(id) === 2207 ? 5000
    : Number(cost) * (1 + pricing.markup_percent / 100);
  if (pricing.flash_sale)
    raw *= 1 - pricing.flash_sale.discount_percent / 100;
  return Math.ceil(raw / 100) * 100;
}
async function viotpCall(env, method, path, body) {
  const res = await fetch("https://api.viotp.net" + path, {
    method,
    headers: { "Content-Type": "application/json",
               "Accept": "application/json",
               "User-Agent": "Mozilla/5.0 (compatible; ThueSoBot/1.0)",
               "Authorization": "Bearer " + env.VIOTP_KEY },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
async function hupCall(env, path) {
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch("https://hupsms.com/api/v1" + path + sep +
    "api_key=" + encodeURIComponent(env.HUPSMS_KEY), {
    headers: { "Accept": "application/json",
               "User-Agent": "Mozilla/5.0 (compatible; ThueSoBot/1.0)" } });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && data.status === "success", status: res.status, data };
}
let servicesCache = { ts: 0, list: null };
async function fetchServices(env) {
  if (servicesCache.list && Date.now() - servicesCache.ts < 60000)
    return servicesCache.list;
  let raw;
  if (env.HUPSMS_KEY) {
    const r = await hupCall(env, "/services");
    if (!r.ok || !Array.isArray(r.data.data)) return null;
    const best = {};
    for (const x of r.data.data) {
      const name = String(x.name || "").trim();
      if (!name || !(Number(x.price) > 0)) continue;
      const k = name.toLowerCase();
      if (!best[k] || Number(x.price) < Number(best[k].price)) best[k] = x;
    }
    raw = Object.values(best).map(x => ({
      id: Number(x.id),
      name: Number(x.id) === 2207 ? "Shopee / ShopeePay" : String(x.name),
      price: Number(x.price) }));
  } else {
    const r = await viotpCall(env, "GET", "/v1/services");
    if (!r.ok || !Array.isArray(r.data)) return null;
    raw = r.data;
  }
  const pin = env.HUPSMS_KEY ? 2207 : 4;
  const list = raw
    .filter(x => x && x.id !== undefined && Number(x.price) > 0)
    .map(x => ({ id: Number(x.id), name: String(x.name || ""),
                 cost: Number(x.price) }))
    .sort((a, b) => (a.id === pin ? -1 : b.id === pin ? 1
                     : a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1));
  servicesCache = { ts: Date.now(), list };
  return list;
}
async function handleServices(env, body, request) {
  const auth = await authUser(env, body, request);
  if (auth.error) return json({ error: auth.error }, auth.status);
  if (!env.HUPSMS_KEY && !env.VIOTP_KEY) return json({ error: "viotp_not_configured" }, 501);
  const list = await fetchServices(env).catch(() => null);
  if (!list) return json({ error: "viotp_error" }, 502);
  const pricing = await getPricing(env);
  const q = String(body.q || "").trim().toLowerCase();
  const out = (q ? list.filter(x => x.name.toLowerCase().includes(q)) : list)
    .slice(0, 50)
    .map(x => ({ id: x.id, name: x.name,
                   price: sellPrice(pricing, x.cost, x.id) }));
  return json({ services: out, markup_percent: pricing.markup_percent,
                flash_sale: pricing.flash_sale,
                balance: await vndBalance(env.DB, auth.user.uid) });
}
async function notifyAdmin(env, text) {
  if (!env.BOT_TOKEN) return;
  try {
    await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendMessage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: 9178696952, text }) });
  } catch {}
}
async function handleRent(env, body, request) {
  const auth = await authUser(env, body, request);
  if (auth.error) return json({ error: auth.error }, auth.status);
  if (!env.HUPSMS_KEY && !env.VIOTP_KEY) return json({ error: "viotp_not_configured" }, 501);
  const serviceId = Math.trunc(Number(body.service_id) || 0);
  const list = await fetchServices(env).catch(() => null);
  const found = list && list.find(x => x.id === serviceId);
  if (!found) return json({ error: "service_not_found" }, 404);
  const pricing = await getPricing(env);
  const svc = { ...found, price: sellPrice(pricing, found.cost, found.id) };
  const uid = auth.user.uid;
  // Giữ tiền nguyên tử trước khi gọi ViOTP để không thuê trùng khi bấm 2 lần /
  // số dư đổi giữa chừng; ViOTP lỗi thì hoàn ngay, khách không mất tiền.
  const held = await changeVnd(env.DB, uid, -svc.price, "rent_hold",
                               "Thuê số " + svc.name);
  if (held === null)
    return json({ error: "insufficient_vnd", balance: await vndBalance(env.DB, uid),
                  price: svc.price }, 402);
  let r;
  if (env.HUPSMS_KEY) {
    const hr = await hupCall(env, "/rent?serviceId=" + serviceId).catch(() => null);
    r = hr && hr.ok && hr.data.data ? { ok: true, data: {
      id: hr.data.data.orderId, phone: hr.data.data.phone,
      phoneLocal: hr.data.data.phone } }
      : { ok: false, data: { code: (hr && hr.data && hr.data.error) || "network",
                             detail: (hr && hr.data && hr.data.message) || "" } };
  } else {
    r = await viotpCall(env, "POST", "/v1/rentals", { serviceId }).catch(() => null);
  }
  if (!r || !r.ok || !r.data || r.data.id === undefined) {
    const balance = await changeVnd(env.DB, uid, svc.price, "rent_refund",
                                    "Hoàn tiền thuê số lỗi " + svc.name);
    return json({ error: "viotp_error",
                  code: (r && r.data && r.data.code) || "network",
                  detail: (r && r.data && r.data.detail) || "",
                  balance }, 502);
  }
  const ins = await env.DB.prepare(
    "INSERT INTO rentals (uid, viotp_id, service_id, service, phone, phone_local, " +
    "code, status, paid, refunded, created_at) VALUES (?, ?, ?, ?, ?, ?, '', 'waiting', ?, 0, ?)")
    .bind(uid, String(r.data.id), serviceId, svc.name,
          String(r.data.phone || ""), String(r.data.phoneLocal || r.data.phone || ""),
          svc.price, nowSec()).run();
  const rental = await env.DB.prepare("SELECT * FROM rentals WHERE id = ?")
    .bind(ins.meta.last_row_id).first();
  await notifyAdmin(env, "🛎️ Khách thuê số " +
    (uid.startsWith("discord:") ? "Discord" : "trong app") + ": ID " + uid + " thuê " + svc.name + " — " + svc.price + "đ, số " + (r.data.phoneLocal || r.data.phone || "") + ".");
  return json({ ok: true, rental, balance: held });
}
async function handleRentals(env, body, request) {
  const auth = await authUser(env, body, request);
  if (auth.error) return json({ error: auth.error }, auth.status);
  await ensureTables(env.DB);
  const rows = await env.DB.prepare(
    "SELECT * FROM rentals WHERE uid = ? ORDER BY id DESC LIMIT 20")
    .bind(auth.user.uid).all();
  return json({ rentals: rows.results || [] });
}
async function handleRentalCheck(env, body, request) {
  const auth = await authUser(env, body, request);
  if (auth.error) return json({ error: auth.error }, auth.status);
  await ensureTables(env.DB);
  const id = Math.trunc(Number(body.id) || 0);
  let rental = await env.DB.prepare(
    "SELECT * FROM rentals WHERE id = ? AND uid = ?")
    .bind(id, auth.user.uid).first();
  if (!rental) return json({ error: "rental_not_found" }, 404);
  if (rental.status !== "waiting")
    return json({ rental, balance: await vndBalance(env.DB, auth.user.uid) });
  let expired = nowSec() - rental.created_at > 300;
  if ((env.HUPSMS_KEY || env.VIOTP_KEY) && rental.viotp_id) {
    let r;
    if (env.HUPSMS_KEY && String(rental.viotp_id).startsWith("HupSMS")) {
      const hr = await hupCall(env, "/check/" +
        encodeURIComponent(rental.viotp_id)).catch(() => null);
      r = hr && hr.ok && hr.data.data ? { ok: true, data: {
        status: hr.data.data.status === "success" ? 1
              : (hr.data.data.status === "expired" ||
                 hr.data.data.status === "cancelled") ? 2 : 0,
        code: hr.data.data.otp || "",
        content: hr.data.data.smsContent || "" } } : null;
    } else {
      r = await viotpCall(env, "GET",
        "/v1/rentals/" + encodeURIComponent(rental.viotp_id)).catch(() => null);
    }
    if (r && r.ok && r.data) {
      if (Number(r.data.status) === 1 && r.data.code) {
        await env.DB.prepare(
          "UPDATE rentals SET status = 'done', code = ? WHERE id = ? AND status = 'waiting'")
          .bind(String(r.data.code), id).run();
        rental = await env.DB.prepare("SELECT * FROM rentals WHERE id = ?")
          .bind(id).first();
        return json({ rental, content: r.data.content || "",
                      balance: await vndBalance(env.DB, auth.user.uid) });
      }
      if (Number(r.data.status) === 2) expired = true;
    }
  }
  if (expired) {
    // Cờ refunded + điều kiện status chống hoàn 2 lần khi poll trùng.
    const claim = await env.DB.prepare(
      "UPDATE rentals SET status = 'expired', refunded = 1 " +
      "WHERE id = ? AND status = 'waiting' AND refunded = 0").bind(id).run();
    let balance = await vndBalance(env.DB, auth.user.uid);
    if (claim.meta && claim.meta.changes > 0) {
      balance = await changeVnd(env.DB, auth.user.uid, rental.paid, "rent_refund",
                                "Hoàn tiền không có mã " + rental.service);
      await notifyAdmin(env, "↩️ Đã hoàn tiền khách thuê số " +
        (auth.user.uid.startsWith("discord:") ? "Discord" : "trong app") +
        ": ID " + auth.user.uid +
        " thuê " + rental.service + " số " + (rental.phone || "") +
        " không có mã, hoàn " + rental.paid + "đ vào ví khách.");
    }
    rental = await env.DB.prepare("SELECT * FROM rentals WHERE id = ?")
      .bind(id).first();
    return json({ rental, balance });
  }
  return json({ rental, balance: await vndBalance(env.DB, auth.user.uid) });
}
async function handleVnd(env, body, request) {
  const auth = await authUser(env, body, request);
  if (auth.error) return json({ error: auth.error }, auth.status);
  const balance = await vndBalance(env.DB, auth.user.uid);
  const txs = await env.DB.prepare(
    "SELECT amount, kind, reason, balance_after, created_at FROM vnd_transactions " +
    "WHERE uid = ? ORDER BY id DESC LIMIT 20").bind(auth.user.uid).all();
  return json({ uid: auth.user.uid, balance, transactions: txs.results || [] });
}
async function handleTopupCheck(env, body, request) {
  const auth = await authUser(env, body, request);
  if (auth.error) return json({ error: auth.error }, auth.status);
  if (!env.SEPAY_TOKEN) return json({ error: "sepay_not_configured" }, 501);
  await ensureTables(env.DB);
  const res = await fetch("https://userapi.sepay.vn/v2/transactions?per_page=20", {
    headers: { "Accept": "application/json",
               "Authorization": "Bearer " + env.SEPAY_TOKEN },
  }).catch(() => null);
  if (!res || !res.ok) return json({ error: "sepay_error" }, 502);
  const data = await res.json().catch(() => ({}));
  let txs = [];
  if (Array.isArray(data)) txs = data;
  else for (const k of ["data", "transactions", "items"])
    if (Array.isArray(data[k])) { txs = data[k]; break; }
  const init = await env.DB.prepare(
    "SELECT value FROM meta WHERE key = 'sepay_initialized'").first();
  const firstRun = !init;
  let credited = 0;
  for (const tx of txs) {
    const txId = String(tx.id || tx.uuid || "");
    if (!txId) continue;
    // Đánh dấu seen nguyên tử: giao dịch chỉ được xử lý đúng 1 lần.
    const claim = await env.DB.prepare(
      "INSERT OR IGNORE INTO sepay_seen (tx_id, created_at) VALUES (?, ?)")
      .bind(txId, nowSec()).run();
    if (!claim.meta || claim.meta.changes === 0) continue;
    if (firstRun) continue; // lần đầu chỉ ghi nhận, không cộng tiền cũ
    const content = String(tx.transaction_content || tx.content || "")
      .replace(/ /g, "").toUpperCase();
    const amount = Math.trunc(Number(tx.amount_in || tx.amount || 0));
    const m = content.match(/NAP(DC)?(\d{5,})/);
    if (m && amount > 0) {
      const topupUid = m[1] ? "discord:" + m[2] : m[2];
      await ensureVnd(env.DB, topupUid);
      await changeVnd(env.DB, topupUid, amount, "topup", "Nạp tiền tự động SePay");
      await notifyAdmin(env, "🏦 Khách " + topupUid + " nạp " + amount +
        "đ qua SePay" + (m[1] ? " Discord." : " trong app."));
      if (topupUid === auth.user.uid) credited += amount;
    }
  }
  if (firstRun)
    await env.DB.prepare(
      "INSERT OR IGNORE INTO meta (key, value) VALUES ('sepay_initialized', '1')").run();
  return json({ ok: true, credited,
                balance: await vndBalance(env.DB, auth.user.uid) });
}
let shopeeCache = { ts: 0, data: null };
async function handleShopee(env, body, request) {
  const auth = await authUser(env, body, request);
  if (auth.error) return json({ error: auth.error }, auth.status);
  if (shopeeCache.data && Date.now() - shopeeCache.ts < 60000)
    return json(shopeeCache.data);
  // Ưu tiên mã bot đồng bộ vào D1 (mới nhất); chưa có mới đọc GitHub.
  try {
    if (env.DB) {
      await ensureTables(env.DB);
      const row = await env.DB.prepare(
        "SELECT value FROM meta WHERE key = 'shopee_codes'").first();
      if (row && row.value) {
        const data = JSON.parse(row.value);
        const out = { updated: data.updated || "", new: data.new || [],
                      old: data.old || [] };
        shopeeCache = { ts: Date.now(), data: out };
        return json(out);
      }
    }
  } catch {}
  try {
    const res = await fetch(
      "https://raw.githubusercontent.com/rhjllp/thueso-miniapp/main/shopee_codes.json");
    if (!res.ok) throw new Error("http");
    const data = await res.json();
    const out = { updated: data.updated || "", new: data.new || [], old: data.old || [] };
    shopeeCache = { ts: Date.now(), data: out };
    return json(out);
  } catch {
    return json({ updated: "", new: [], old: [], error: "shopee_unavailable" });
  }
}

/* ---------- Nguồn hàng Công Cụ Giá Rẻ cho Mini App ---------- */
const CCGR_CAT_MAP = [
  ["netflix","netflix"],["spotify","spotify"],["youtube","youtube"],
  ["muse","muse-ai"],["chatgpt","chatgpt"],["gemini","google-ai"],["capcut","capcut"],
  ["canva","canva"],["wink","wink"],["notion","notion"],["zoom","zoom"],
  ["duolingo","duolingo"],["adobe","adobe"],["key windows","key-windows"],
  ["microsoft","microsoft"],["office","microsoft"],["windows","key-windows"],
  ["figma","figma"],["vpn","vpn"],["icloud","vpn"],["grok","grok"],
  ["perplexity","grok"],["claude","claude"],["veo","veo3"],["kling","veo3"],
  ["elevenlabs","heygen"],["grammarly","notion"],["meitu","wink"],
];
const CCGR_CATS = [
  {id:"muse-ai",name:"Muse AI",icon:"〽️"},
  {id:"netflix",name:"Netflix Premium",icon:"🎬"},
  {id:"adobe",name:"Adobe Creative Cloud",icon:"🅰️"},
  {id:"microsoft",name:"Microsoft 365",icon:"🪟"},
  {id:"spotify",name:"Spotify Premium",icon:"🎵"},
  {id:"youtube",name:"YouTube Premium",icon:"▶️"},
];
function ccgrCat(pkgName, slug) {
  for (const text of [String(pkgName).toLowerCase(), String(slug).toLowerCase()])
    for (const [key, cat] of CCGR_CAT_MAP)
      if (text.includes(key)) return cat;
  return "google-ai";
}
async function ccgrMarkup(env) {
  try {
    if (env.DB) {
      await ensureTables(env.DB);
      const row = await env.DB.prepare(
        "SELECT value FROM meta WHERE key = 'ccgr_markup_percent'").first();
      if (row) { const v = Number(row.value); if (Number.isFinite(v)) return v; }
    }
  } catch {}
  return 20;
}
async function ccgrFetch(env, sub, init) {
  const res = await fetch("https://congcugiare.store/api/v1/" + sub, init);
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.success) return null;
  return data.data;
}
function ccgrHeaders(env, extra) {
  return Object.assign({ "Accept": "application/json",
    "X-API-Key": env.CCGR_KEY, "X-API-Secret": env.CCGR_SECRET }, extra || {});
}
let ccgrCache = { ts: 0, data: null };
async function ccgrProducts(env) {
  if (!env.CCGR_KEY || !env.CCGR_SECRET) return [];
  if (ccgrCache.data && Date.now() - ccgrCache.ts < 60000) return ccgrCache.data;
  const data = await ccgrFetch(env, "products/list",
    { headers: ccgrHeaders(env) });
  if (!data) return ccgrCache.data || [];
  const markup = await ccgrMarkup(env);
  const out = [];
  for (const prod of data.products || []) {
    for (const pk of prod.packages || []) {
      if (pk.delivery_type === "workspace" || pk.requires_email ||
          (pk.fields && pk.fields.length)) continue;
      const cost = Math.trunc(Number(pk.final_price) || 0);
      if (cost <= 0) continue;
      if (["netflix", "adobe", "microsoft", "key-windows", "spotify",
           "youtube", "duolingo", "wink", "vpn", "figma", "zoom"]
          .includes(ccgrCat(pk.name, prod.slug || ""))) continue;
      out.push({
        id: "ccgr_" + pk.id, cat: ccgrCat(pk.name, prod.slug || ""),
        name: pk.name,
        price: Math.ceil(cost * (1 + markup / 100) / 100) * 100,
        desc: String(prod.description || "").slice(0, 300),
        available: Math.trunc(Number(pk.stock_count) || 0),
        source: "ccgr", ccgr_package_id: String(pk.id), cost,
      });
    }
  }
  ccgrCache = { ts: Date.now(), data: out };
  return out;
}

const STN_AI_CATS = new Set(["canva", "capcut", "gemini", "muse ai",
  "chatgpt", "grok", "elevenlabs", "claude", "veo 4", "suno", "kling",
  "cursor", "heygen", "kimi", "qwen", "notion", "grammarly", "veo",
  "deepseek api"]);
let stnCache = { ts: 0, data: null };
async function catMarkups(env) {
  try {
    if (env.DB) {
      await ensureTables(env.DB);
      const row = await env.DB.prepare(
        "SELECT value FROM meta WHERE key = 'cat_markup_json'").first();
      if (row) return JSON.parse(row.value) || {};
    }
  } catch {}
  return {};
}
async function stnProducts(env) {
  if (!env.STN_KEY) return [];
  if (stnCache.data && Date.now() - stnCache.ts < 60000) return stnCache.data;
  const res = await fetch("https://shoptainguyenmmo.vn/api/products.php?api_key=" +
    encodeURIComponent(env.STN_KEY), { headers: { Accept: "application/json" } });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.status !== "success")
    return stnCache.data || [];
  const markup = await ccgrMarkup(env);
  const catMk = await catMarkups(env);
  const out = [];
  for (const cat of data.categories || []) {
    // Nguồn đổi tên danh mục AI thành dạng "ChatGPT 2", "Claude 2"...
    const catName = String(cat.name || "").trim().toLowerCase()
      .replace(/\s+\d+$/, "");
    if (!STN_AI_CATS.has(catName)) continue;
    for (const pk of cat.products || []) {
      const cost = Math.trunc(Number(pk.price) || 0);
      if (cost <= 0) continue;
      const catId = ccgrCat(pk.name, cat.name || "");
      const m = Number.isFinite(Number(catMk[catId])) && catId in catMk
        ? Number(catMk[catId]) : markup;
      out.push({
        id: "stn_" + pk.id, cat: catId,
        name: pk.name,
        price: Math.ceil(cost * (1 + m / 100) / 100) * 100,
        desc: String(pk.description || "").slice(0, 300),
        available: Math.trunc(Number(pk.amount) || 0),
        source: "stn", stn_product_id: String(pk.id), cost,
      });
    }
  }
  stnCache = { ts: Date.now(), data: out };
  return out;
}
async function manualProducts(env) {
  try {
    if (env.DB) {
      await ensureTables(env.DB);
      const row = await env.DB.prepare(
        "SELECT value FROM meta WHERE key = 'manual_products'").first();
      if (row) return JSON.parse(row.value) || { products: [], categories: [] };
    }
  } catch {}
  return { products: [], categories: [] };
}
async function handleProducts(env, body) {
  const all = await stnProducts(env);
  const products = all.map(p => {
    const { cost, ccgr_package_id, stn_product_id, ...pub } = p;
    return pub;
  });
  const manual = await manualProducts(env);
  const cats = [...CCGR_CATS];
  for (const c of manual.categories || [])
    if (!cats.some(x => x.id === c.id)) cats.push(c);
  const manualPub = (manual.products || []).map(p => {
    const { stock, ...pub } = p;
    return pub;
  });
  return json({ ok: true, categories: cats,
                products: [...manualPub, ...products] });
}
async function handleBuy(env, body, request) {
  const auth = await authUser(env, body, request);
  if (auth.error) return json({ error: auth.error }, auth.status);
  // price = tổng tiền của đơn (app đã tính số lượng + mã giảm giá).
  // Giá tĩnh từ app như đã ghi trong WORKER_SETUP.md.
  const price = Math.trunc(Number(body.price) || 0);
  const qty = Math.max(1, Math.min(100, Math.trunc(Number(body.qty) || 1)));
  const productId = String(body.product_id || "").slice(0, 64);
  const name = String(body.name || "").slice(0, 200);
  if (!productId || price <= 0 || price > 100000000)
    return json({ error: "bad_order" }, 400);
  const uid = auth.user.uid;
  if (productId.startsWith("stn_")) {
    const pid = productId.slice(4);
    const list = await stnProducts(env);
    const prod = list.find(p => p.stn_product_id === pid);
    if (!prod) return json({ error: "product_not_found" }, 404);
    if (prod.available < qty) return json({ error: "out_of_stock" }, 409);
    let total = prod.price * qty;
    if (body.promo) total -= Math.min(15000, Math.round(total * 0.10));
    const bal2 = await changeVnd(env.DB, uid, -total, "buy",
                                 "Mua " + prod.name + " x" + qty);
    if (bal2 === null)
      return json({ error: "insufficient_vnd",
                    balance: await vndBalance(env.DB, uid), price: total }, 402);
    const oid = "DH" + Date.now().toString(36).toUpperCase() +
      Math.floor(Math.random() * 1296).toString(36).toUpperCase().padStart(2, "0");
    let items = [];
    try {
      const res = await fetch(
        "https://shoptainguyenmmo.vn/api/buy_product?api_key=" +
        encodeURIComponent(env.STN_KEY), {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded",
                     Accept: "application/json" },
          body: new URLSearchParams({ action: "buyProduct", id: pid,
                                      amount: String(qty) }).toString(),
        });
      const data = await res.json().catch(() => null);
      if (data && data.status === "success")
        items = (data.data || []).map(String);
    } catch {}
    if (!items.length) {
      const refundBal = await changeVnd(env.DB, uid, total, "refund",
                                        "Hoàn tiền đơn lỗi " + oid);
      return json({ error: "supplier_error", balance: refundBal }, 502);
    }
    stnCache = { ts: 0, data: null };
    await env.DB.prepare(
      "INSERT INTO orders (id, uid, product_id, product_name, price, qty, delivered, status, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(oid, uid, productId, prod.name, total, qty,
            items.join("\n"), "delivered", nowSec()).run();
    const order2 = await env.DB.prepare("SELECT * FROM orders WHERE id = ?")
      .bind(oid).first();
    await notifyAdmin(env, "🛎️ Đơn mới " +
      (uid.startsWith("discord:") ? "Discord" : "trong app") + " " + oid + ": ID " + uid + " mua " + prod.name + " — " + total + "đ.");
    return json({ ok: true, order: order2, balance: bal2, delivered: items });
  }
  if (productId.startsWith("ccgr_")) {
    const pkgId = productId.slice(5);
    const list = await ccgrProducts(env);
    const prod = list.find(p => p.ccgr_package_id === pkgId);
    if (!prod) return json({ error: "product_not_found" }, 404);
    if (prod.available < qty) return json({ error: "out_of_stock" }, 409);
    let total = prod.price * qty;
    if (body.promo) total -= Math.min(15000, Math.round(total * 0.10));
    const bal2 = await changeVnd(env.DB, uid, -total, "buy",
                                 "Mua " + prod.name + " x" + qty);
    if (bal2 === null)
      return json({ error: "insufficient_vnd",
                    balance: await vndBalance(env.DB, uid), price: total }, 402);
    const oid = "DH" + Date.now().toString(36).toUpperCase() +
      Math.floor(Math.random() * 1296).toString(36).toUpperCase().padStart(2, "0");
    const data = await ccgrFetch(env, "orders/create", {
      method: "POST",
      headers: ccgrHeaders(env, { "Content-Type": "application/json",
                                   "Idempotency-Key": oid }),
      body: JSON.stringify({ items: [{ package_id: pkgId, quantity: qty }] }),
    });
    const orders = (data && data.orders) || [];
    let items = [];
    for (const od of orders) items = items.concat((od.delivery || {}).items || []);
    for (const od of orders) {
      let waited = 0;
      while (!items.length && od.order_id && waited < 60) {
        await new Promise(r => setTimeout(r, 5000));
        waited += 5;
        const st = await ccgrFetch(env,
          "orders/status?order_id=" + encodeURIComponent(od.order_id),
          { headers: ccgrHeaders(env) });
        if (st) {
          items = items.concat((st.delivery || {}).items || []);
          if (["completed","failed","cancelled","refunded"].includes(st.status))
            break;
        }
      }
    }
    if (!orders.length) {
      const refundBal = await changeVnd(env.DB, uid, total, "refund",
                                        "Hoàn tiền đơn lỗi " + oid);
      return json({ error: "supplier_error", balance: refundBal }, 502);
    }
    ccgrCache = { ts: 0, data: null };
    await env.DB.prepare(
      "INSERT INTO orders (id, uid, product_id, product_name, price, qty, delivered, status, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(oid, uid, productId, prod.name, total, qty,
            items.join("\n"), items.length ? "delivered" : "manual",
            nowSec()).run();
    const order2 = await env.DB.prepare("SELECT * FROM orders WHERE id = ?")
      .bind(oid).first();
    await notifyAdmin(env, "🛎️ Đơn mới " +
      (uid.startsWith("discord:") ? "Discord" : "trong app") + " " + oid + ": ID " + uid + " mua " + prod.name + " — " + total + "đ.");
    return json({ ok: true, order: order2, balance: bal2, delivered: items });
  }
  // Hàng thủ công: trừ kho thật, giao tk/mk từ kho.
  const manual = await manualProducts(env);
  const mprod = (manual.products || []).find(p => p.id === productId);
  let deliveredItems = [];
  if (!mprod) return json({ error: "product_not_found" }, 404);
  if (Number(mprod.available || 0) < qty)
    return json({ error: "out_of_stock" }, 409);
  let expected = Math.trunc(Number(mprod.price) || 0) * qty;
  if (body.promo) expected -= Math.min(15000, Math.round(expected * 0.10));
  if (price !== expected)
    return json({ error: "price_changed", price: expected }, 409);
  const balance = await changeVnd(env.DB, uid, -price, "buy",
                                  "Mua " + mprod.name + " x" + qty);
  if (balance === null)
    return json({ error: "insufficient_vnd",
                  balance: await vndBalance(env.DB, uid), price }, 402);
  mprod.available = Math.max(0, Number(mprod.available || 0) - qty);
  if (Array.isArray(mprod.stock))
    deliveredItems = mprod.stock.splice(0, qty).map(String);
  await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES ('manual_products', ?) " +
    "ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(manual)).run();
  const orderId = "DH" + Date.now().toString(36).toUpperCase() +
    Math.floor(Math.random() * 1296).toString(36).toUpperCase().padStart(2, "0");
  await env.DB.prepare(
    "INSERT INTO orders (id, uid, product_id, product_name, price, qty, delivered, status, created_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(orderId, uid, productId, mprod.name, price, qty,
          deliveredItems.join("\n"),
          deliveredItems.length ? "delivered" : "manual", nowSec()).run();
  const order = await env.DB.prepare("SELECT * FROM orders WHERE id = ?")
    .bind(orderId).first();
  await notifyAdmin(env, "🛎️ Đơn mới " +
    (uid.startsWith("discord:") ? "Discord" : "trong app") + " " + orderId +
    ": ID " + uid + " mua " + mprod.name + " — " + price + "đ.");
  return json({ ok: true, order, balance, delivered: deliveredItems,
                guide: mprod ? (mprod.guide || "") : "" });
}

/* ---------- Admin ---------- */
function isAdmin(request, env) {
  return !!env.ADMIN_SECRET &&
    safeEqual(request.headers.get("X-Admin-Secret") || "", env.ADMIN_SECRET);
}
async function handleAdmin(request, env, body, path) {
  if (!isAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  if (!env.DB) return json({ error: "wallet_not_configured" }, 501);
  await ensureTables(env.DB);
  if (path === "/admin/users") {
    const q = String(body.q || "").trim();
    const rows = q
      ? await env.DB.prepare(
          "SELECT uid, name, balance, total_used, created_at FROM users " +
          "WHERE uid LIKE ? OR name LIKE ? ORDER BY created_at DESC LIMIT 100")
          .bind("%" + q + "%", "%" + q + "%").all()
      : await env.DB.prepare(
          "SELECT uid, name, balance, total_used, created_at FROM users " +
          "ORDER BY created_at DESC LIMIT 100").all();
    return json({ users: rows.results || [] });
  }
  if (path === "/admin/adjust") {
    const uid = String(body.uid || "").trim();
    const amount = Math.trunc(Number(body.amount) || 0);
    if (!uid || !amount || Math.abs(amount) > 100000000)
      return json({ error: "bad_adjust" }, 400);
    const user = await env.DB.prepare("SELECT * FROM users WHERE uid = ?")
      .bind(uid).first();
    if (!user) return json({ error: "user_not_found" }, 404);
    // Trừ không cho số dư âm: trừ tối đa về 0, báo số trừ thật.
    const applied = amount > 0 ? amount : -Math.min(-amount, user.balance);
    if (applied !== 0)
      await env.DB.prepare("UPDATE users SET balance = balance + ? WHERE uid = ?")
        .bind(applied, uid).run();
    const after = await env.DB.prepare("SELECT balance FROM users WHERE uid = ?")
      .bind(uid).first();
    const balance = after ? after.balance : user.balance + applied;
    await addTx(env.DB, uid, applied, "admin", body.reason || "", balance);
    return json({ ok: true, uid, requested: amount, applied, balance });
  }
  if (path === "/admin/vnd/adjust") {
    const uid = String(body.uid || "").trim();
    const amount = Math.trunc(Number(body.amount) || 0);
    if (!uid || !amount || Math.abs(amount) > 100000000)
      return json({ error: "bad_adjust" }, 400);
    const cur = await vndBalance(env.DB, uid);
    const applied = amount > 0 ? amount : -Math.min(-amount, cur);
    const kind = /^[a-z_]{1,32}$/.test(String(body.kind || ""))
      ? String(body.kind) : "admin";
    const balance = applied === 0 ? cur
      : await changeVnd(env.DB, uid, applied, kind, body.reason || "");
    return json({ ok: true, uid, requested: amount, applied, balance });
  }
  if (path === "/admin/vnd/balance") {
    // Bot đọc ví chung: số dư + giao dịch gần nhất của 1 người dùng.
    const uid = String(body.uid || "").trim();
    if (!uid) return json({ error: "bad_uid" }, 400);
    const balance = await vndBalance(env.DB, uid);
    const txs = await env.DB.prepare(
      "SELECT amount, kind, reason, balance_after, created_at " +
      "FROM vnd_transactions WHERE uid = ? ORDER BY id DESC LIMIT 20")
      .bind(uid).all();
    return json({ uid, balance, transactions: txs.results || [] });
  }
  if (path === "/admin/vnd/set") {
    // Đặt số dư tuyệt đối (di chuyển ví bot cũ lên ví chung lần đầu);
    // ghi giao dịch đúng phần chênh lệch.
    const uid = String(body.uid || "").trim();
    const target = Math.trunc(Number(body.balance));
    if (!uid || !Number.isFinite(target) || target < 0 ||
        target > 100000000000)
      return json({ error: "bad_balance" }, 400);
    const cur = await vndBalance(env.DB, uid);
    const diff = target - cur;
    let balance = cur;
    if (diff !== 0) {
      await env.DB.prepare(
        "UPDATE vnd_wallets SET balance = ?, updated_at = ? WHERE uid = ?")
        .bind(target, nowSec(), uid).run();
      balance = await vndBalance(env.DB, uid);
      await addVndTx(env.DB, uid, diff, "migration",
                     body.reason || "Di chuyển số dư từ bot", balance);
    }
    return json({ ok: true, uid, balance, diff });
  }
  if (path === "/admin/sepay/claim") {
    // Bot giành quyền xử lý 1 giao dịch SePay trước khi cộng tiền,
    // dùng chung bảng sepay_seen với /topup/check của Mini App để
    // nạp tiền không bị cộng 2 lần khi cả bot và app cùng canh.
    const txId = String(body.tx_id || "").trim();
    if (!txId) return json({ error: "bad_tx" }, 400);
    const claim = await env.DB.prepare(
      "INSERT OR IGNORE INTO sepay_seen (tx_id, created_at) VALUES (?, ?)")
      .bind(txId, nowSec()).run();
    return json({ ok: true, tx_id: txId,
                  claimed: !!(claim.meta && claim.meta.changes > 0) });
  }
  if (path === "/admin/pricing") {
    // Bot đồng bộ giá bán: markup + flash sale vào meta để Mini App
    // đổi giá theo bot (tự tăng/giảm 20 phút, /loinhuan, /flashsale).
    const markup = validMarkup(body.markup_percent);
    if (markup === null) return json({ error: "bad_markup" }, 400);
    let flashSale = null;
    if (body.flash_sale !== null && body.flash_sale !== undefined) {
      flashSale = activeFlashSale(body.flash_sale);
      // Flash sale đã hết hạn bot gửi kèm thì coi như tắt, không lỗi.
      if (!flashSale && Number(body.flash_sale.until) > nowSec())
        return json({ error: "bad_flash_sale" }, 400);
    }
    await env.DB.prepare(
      "INSERT INTO meta (key, value) VALUES ('markup_percent', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(String(markup)).run();
    if (body.cat_markup && typeof body.cat_markup === "object") {
      await env.DB.prepare(
        "INSERT INTO meta (key, value) VALUES ('cat_markup_json', ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(JSON.stringify(body.cat_markup)).run();
      stnCache = { ts: 0, data: null };
    }
    const ccgrMarkupVal = Number(body.ccgr_markup_percent);
    if (Number.isFinite(ccgrMarkupVal) && ccgrMarkupVal >= 0 &&
        ccgrMarkupVal <= 500) {
      await env.DB.prepare(
        "INSERT INTO meta (key, value) VALUES ('ccgr_markup_percent', ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(String(ccgrMarkupVal)).run();
      ccgrCache = { ts: 0, data: null };
    }
    if (flashSale)
      await env.DB.prepare(
        "INSERT INTO meta (key, value) VALUES ('flash_sale', ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(JSON.stringify(flashSale)).run();
    else
      await env.DB.prepare("DELETE FROM meta WHERE key = 'flash_sale'").run();
    return json({ ok: true, markup_percent: markup, flash_sale: flashSale });
  }
  if (path === "/admin/shopee") {
    // Bot đồng bộ mã Shopee mới nhất vào D1 để Mini App không hiện
    // mã cũ trên GitHub (mã đổi mỗi 2 phút).
    const data = { updated: String(body.updated || ""),
                   new: Array.isArray(body.new) ? body.new.slice(0, 20) : [],
                   old: Array.isArray(body.old) ? body.old.slice(0, 20) : [] };
    await env.DB.prepare(
      "INSERT INTO meta (key, value) VALUES ('shopee_codes', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify(data)).run();
    shopeeCache = { ts: 0, data: null };
    return json({ ok: true, updated: data.updated,
                  new: data.new.length, old: data.old.length });
  }
  if (path === "/admin/manual") {
    if (body.action === "get") {
      const manual = await manualProducts(env);
      return json({ ok: true, products: manual.products || [],
                    categories: manual.categories || [] });
    }
    const data = { products: Array.isArray(body.products)
                     ? body.products.slice(0, 500) : [],
                   categories: Array.isArray(body.categories)
                     ? body.categories.slice(0, 100) : [] };
    await env.DB.prepare(
      "INSERT INTO meta (key, value) VALUES ('manual_products', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify(data)).run();
    return json({ ok: true, products: data.products.length });
  }
  if (path === "/admin/orders") {
    const rows = await env.DB.prepare(
      "SELECT * FROM orders ORDER BY created_at DESC LIMIT 100").all();
    return json({ orders: rows.results || [] });
  }
  if (path === "/admin/gift/create") {
    const code = String(body.code || "").trim().toUpperCase();
    const amount = Math.trunc(Number(body.amount) || 0);
    const maxUses = Math.max(0, Math.trunc(Number(body.max_uses) || 0));
    const days = Math.max(0, Math.trunc(Number(body.days) || 0));
    if (!/^[A-Z0-9_-]{3,32}$/.test(code) || amount <= 0)
      return json({ error: "bad_gift" }, 400);
    try {
      await env.DB.prepare(
        "INSERT INTO gift_codes (code, amount, max_uses, used_count, expires_at, active) " +
        "VALUES (?, ?, ?, 0, ?, 1)")
        .bind(code, amount, maxUses, days ? nowSec() + days * 86400 : 0).run();
    } catch { return json({ error: "gift_exists" }, 409); }
    return json({ ok: true, code, amount, max_uses: maxUses,
                  expires_at: days ? nowSec() + days * 86400 : 0 });
  }
  if (path === "/admin/discord/config") {
    const cfg = { bank: String(body.bank || "").slice(0, 40),
                  acc: String(body.acc || "").slice(0, 40),
                  name: String(body.name || "").slice(0, 100) };
    if (!cfg.bank || !cfg.acc) return json({ error: "bad_bank_config" }, 400);
    await env.DB.prepare(
      "INSERT INTO meta (key, value) VALUES ('discord_bank_config', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify(cfg)).run();
    return json({ ok: true, bank: cfg.bank });
  }
  if (path === "/admin/discord/register") {
    if (!env.DISCORD_BOT_TOKEN)
      return json({ error: "discord_token_not_configured" }, 501);
    const token = String(env.DISCORD_BOT_TOKEN).replace(/^Bot\s+/i, "");
    const res = await fetch(
      "https://discord.com/api/v10/applications/" + DISCORD_APP_ID + "/commands",
      { method: "PUT",
        headers: { "Content-Type": "application/json",
                   "Authorization": "Bot " + token,
                   "User-Agent": "DiscordBot (https://rhjllp.github.io/thueso-miniapp/, 1.0)" },
        body: JSON.stringify(DISCORD_COMMANDS) });
    const data = await res.json().catch(() => ({}));
    return json({ ok: res.ok, status: res.status,
                  commands: Array.isArray(data) ? data.map(c => c.name) : [],
                  error: res.ok ? undefined : data }, res.ok ? 200 : 502);
  }
  if (path === "/admin/ccgr") {
    // Proxy Công Cụ Giá Rẻ: bot gọi qua Worker vì API bắt gửi cặp
    // X-API-Key + X-API-Secret cùng lúc. Secret CCGR_KEY/CCGR_SECRET.
    if (!env.CCGR_KEY || !env.CCGR_SECRET)
      return json({ error: "ccgr_not_configured" }, 501);
    const allowed = {
      "products/list": "GET", "categories/list": "GET",
      "account/balance": "GET", "account/info": "GET",
      "orders/create": "POST", "orders/status": "GET",
      "orders/list": "GET",
    };
    const sub = String(body.path || "").replace(/^\/+/, "");
    if (!allowed[sub]) return json({ error: "bad_path" }, 400);
    const headers = { "Accept": "application/json",
      "X-API-Key": env.CCGR_KEY, "X-API-Secret": env.CCGR_SECRET };
    const init = { method: allowed[sub], headers };
    let url = "https://congcugiare.store/api/v1/" + sub;
    if (allowed[sub] === "POST") {
      headers["Content-Type"] = "application/json";
      if (body.idempotency_key)
        headers["Idempotency-Key"] = String(body.idempotency_key);
      init.body = JSON.stringify(body.payload || {});
    } else if (body.query && typeof body.query === "object") {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(body.query))
        if (v !== null && v !== undefined) qs.set(k, String(v));
      const s = qs.toString();
      if (s) url += "?" + s;
    }
    const res = await fetch(url, init);
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 2000) }; }
    return json({ ok: res.ok, status: res.status, data });
  }
  return json({ error: "not_found" }, 404);
}

/* ---------- Discord HTTP Interactions: full shop trên Worker ---------- */
const DISCORD_APP_ID = "1584516337558884384";
const DISCORD_PUBLIC_KEY =
  "614f10dda5525e89b10e0cbde454fd81bfe4561a42ffcb4651fbd55893663c0b";
const DISCORD_COMMANDS = [
  { name: "menu", description: "Mở menu Tmmo Thuê Số" },
  { name: "shop", description: "Mua gói AI", options: [
    { name: "tu_khoa", description: "Tìm gói AI", type: 3, required: false }] },
  { name: "thueso", description: "Thuê số nhận mã OTP", options: [
    { name: "dich_vu", description: "Tên dịch vụ, ví dụ Shopee", type: 3, required: false }] },
  { name: "lich-su", description: "Lịch sử thuê số" },
  { name: "vi", description: "Xem ví tiền và Token ASTRAL" },
  { name: "nap", description: "Nạp tiền vào ví bằng QR", options: [
    { name: "so_tien", description: "Số tiền nạp (VNĐ)", type: 4, required: false,
      min_value: 1000, max_value: 100000000 }] },
  { name: "ma-shopee", description: "Mã Shopee giảm giá đơn 0đ" },
  { name: "ai", description: "Chat AI ASTRAL", options: [
    { name: "cau_hoi", description: "Câu hỏi cho AI", type: 3, required: false },
    { name: "mo_hinh", description: "Mô hình AI", type: 3, required: false, choices: [
      { name: "Claude Opus 5.5", value: "claude" },
      { name: "GPT-6.3 Astra", value: "gpt" },
      { name: "DeepSeek", value: "deepseek" }] }] },
  { name: "ai-xoa", description: "Xóa ngữ cảnh Chat AI" },
  { name: "id", description: "Xem Discord ID của bạn" },
  { name: "hotro", description: "Hỗ trợ Tmmo Thuê Số" },
].map(c => ({ ...c, type: 1, integration_types: [0, 1], contexts: [0, 1, 2] }));

const dcMoney = n => Number(n || 0).toLocaleString("vi-VN") + "đ";
const dcCut = (s, n) => String(s || "").slice(0, n);
const dcEmbed = (title, description, color = 0x5865f2, fields, image) => ({
  title: dcCut(title, 256), description: dcCut(description, 4000), color,
  ...(fields && fields.length ? { fields: fields.slice(0, 25) } : {}),
  ...(image ? { image: { url: image } } : {}),
  footer: { text: "Tmmo Thuê Số • Shop AI • Thuê số OTP" },
});
const dcBtn = (id, label, style = 2, emoji) => ({
  type: 2, custom_id: dcCut(id, 100), label: dcCut(label, 80), style,
  ...(emoji ? { emoji: { name: emoji } } : {}) });
const dcRow = (...components) => ({ type: 1, components: components.slice(0, 5) });
const dcSelect = (id, placeholder, options) => dcRow({
  type: 3, custom_id: dcCut(id, 100), placeholder: dcCut(placeholder, 150),
  min_values: 1, max_values: 1,
  options: options.slice(0, 25).map(o => ({
    label: dcCut(o.label, 100), value: dcCut(o.value, 100),
    ...(o.description ? { description: dcCut(o.description, 100) } : {}),
    ...(o.emoji ? { emoji: { name: o.emoji } } : {}) })) });
const dcMsg = data => ({ type: 4, data: { flags: 64, ...data } });
const dcUpdate = data => ({ type: 7, data });
const dcModal = (id, title, label, placeholder, style = 1, required = true) => ({
  type: 9, data: { custom_id: id, title: dcCut(title, 45), components: [dcRow({
    type: 4, custom_id: "value", label: dcCut(label, 45), style,
    placeholder: dcCut(placeholder, 100), required,
    min_length: required ? 1 : 0, max_length: style === 2 ? 4000 : 200 })] } });
const dcUser = interaction =>
  (interaction.member && interaction.member.user) || interaction.user || {};
const dcName = user => user.global_name || user.username || "Khách Discord";
const dcOptions = interaction => Object.fromEntries(
  ((interaction.data && interaction.data.options) || []).map(o => [o.name, o.value]));
const dcB64 = s => btoa(unescape(encodeURIComponent(String(s || ""))))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const dcUnb64 = s => {
  try {
    s = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    return decodeURIComponent(escape(atob(s)));
  } catch { return ""; }
};
function dcBaseBody(interaction) {
  const user = dcUser(interaction);
  return { platform: "discord", discord_id: String(user.id || ""),
           name: dcName(user) };
}
async function dcCall(env, handler, interaction, extra = {}) {
  const request = new Request("https://discord.internal/", {
    method: "POST", headers: { "X-Admin-Secret": env.ADMIN_SECRET || "" } });
  const body = { ...dcBaseBody(interaction), ...extra };
  const res = handler === handleChat
    ? await handler(request, env, body)
    : await handler(env, body, request);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
async function dcEditOriginal(interaction, data) {
  await fetch("https://discord.com/api/v10/webhooks/" + DISCORD_APP_ID + "/" +
    encodeURIComponent(interaction.token) + "/messages/@original", {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: "", embeds: [], components: [], ...data }) })
    .catch(() => {});
}
function dcDefer(ctx, interaction, work, update = false) {
  const run = (async () => {
    let data;
    try { data = await work(); }
    catch {
      data = { embeds: [dcEmbed("⚠️ Có lỗi xảy ra",
        "Shop chưa xử lý được yêu cầu này. Bạn thử lại sau ít phút nhé.", 0xed4245)],
        components: [dcRow(dcBtn("dc:menu", "Về menu", 1, "🏠"))] };
    }
    await dcEditOriginal(interaction, data);
  })();
  if (ctx && ctx.waitUntil) ctx.waitUntil(run);
  return update ? { type: 6 } : { type: 5, data: { flags: 64 } };
}
function dcMenuData() {
  return { embeds: [dcEmbed("🛍️ Tmmo Thuê Số",
    "Chào bạn đến với shop!\n\n" +
    "🤖 **Shop AI** — ChatGPT, Claude, Gemini, CapCut, Canva...\n" +
    "📱 **Thuê số OTP** — nhận mã trong 5 phút, không có mã hoàn 100%\n" +
    "🎟️ **Mã Shopee** — mã giảm giá đơn 0đ cập nhật liên tục\n" +
    "✨ **Chat AI ASTRAL** — Claude, GPT và DeepSeek\n\n" +
    "Ví Discord tách riêng theo tài khoản Discord của bạn.", 0x00b0f4)],
    components: [
      dcRow(dcBtn("dc:shop", "Shop AI", 1, "🤖"),
            dcBtn("dc:rent", "Thuê số", 3, "📱")),
      dcRow(dcBtn("dc:wallet", "Ví / Nạp tiền", 2, "💳"),
            dcBtn("dc:shopee:new", "Mã Shopee", 2, "🎟️")),
      dcRow(dcBtn("dc:ai", "Chat AI", 1, "✨"),
            dcBtn("dc:support", "Hỗ trợ", 2, "🆘"))] };
}
async function dcProducts(env) {
  const res = await handleProducts(env, {});
  return res.json().catch(() => ({ products: [], categories: [] }));
}
async function dcShopData(env, cat = "all", page = 0, query = "") {
  const data = await dcProducts(env);
  const products = data.products || [];
  const cats = data.categories || [];
  const counts = {};
  for (const p of products) counts[p.cat] = (counts[p.cat] || 0) + 1;
  let list = products.filter(p =>
    (cat === "all" || p.cat === cat) &&
    (!query || String(p.name).toLowerCase().includes(query.toLowerCase())));
  list.sort((a, b) => Number(a.price) - Number(b.price));
  const pages = Math.max(1, Math.ceil(list.length / 10));
  page = Math.max(0, Math.min(page, pages - 1));
  const shown = list.slice(page * 10, page * 10 + 10);
  const catName = cat === "all" ? "Tất cả gói AI"
    : ((cats.find(c => c.id === cat) || {}).name || cat);
  const lines = shown.length ? shown.map((p, i) =>
    `**${page * 10 + i + 1}. ${dcCut(p.name, 90)}**\n` +
    `💰 ${dcMoney(p.price)}${Number(p.available) > 0 ? "" : " • ❌ HẾT HÀNG"}`)
    .join("\n\n") : "Chưa có gói phù hợp.";
  const q = dcB64(query);
  const components = [
    dcSelect("dc:shopcat:" + q, "Chọn danh mục AI", [
      { label: `Tất cả (${products.length})`, value: "all", emoji: "🛍️" },
      ...cats.filter(c => counts[c.id]).map(c => ({
        label: `${c.name} (${counts[c.id]})`, value: c.id }))])];
  if (shown.length)
    components.push(dcSelect("dc:product", "Chọn gói để mua", shown.map(p => ({
      label: dcCut(p.name, 100), value: p.id,
      description: dcMoney(p.price) +
        (Number(p.available) > 0 ? "" : " • Hết hàng") }))));
  components.push(dcRow(
    dcBtn(`dc:shop:${cat}:${page - 1}:${q}`, "Trang trước", 2, "⬅️"),
    dcBtn("dc:shopsearch", "Tìm gói", 1, "🔎"),
    dcBtn(`dc:shop:${cat}:${page + 1}:${q}`, "Trang sau", 2, "➡️"),
    dcBtn("dc:menu", "Menu", 2, "🏠")));
  return { embeds: [dcEmbed(`🤖 ${catName}`,
    (query ? `Kết quả tìm “${dcCut(query, 80)}” • ` : "") +
    `${list.length} gói • Trang ${page + 1}/${pages}\n\n${lines}`, 0x00b0f4)],
    components };
}
function dcPromoTotal(price, qty, promo) {
  let total = Number(price) * qty;
  if (promo) total -= Math.min(15000, Math.round(total * 0.10));
  return total;
}
async function dcProductData(env, productId, qty = 1, promo = false) {
  const data = await dcProducts(env);
  const p = (data.products || []).find(x => x.id === productId);
  if (!p) return { embeds: [dcEmbed("❌ Không tìm thấy gói",
    "Gói này vừa hết hoặc đã bị gỡ. Bạn chọn gói khác nhé.", 0xed4245)],
    components: [dcRow(dcBtn("dc:shop", "Về Shop AI", 1, "🤖"))] };
  qty = Math.max(1, Math.min(10, qty));
  const total = dcPromoTotal(p.price, qty, promo);
  const out = Number(p.available) < qty;
  return { embeds: [dcEmbed("🤖 " + dcCut(p.name, 200),
    `${dcCut(p.desc || "Giao hàng tự động ngay sau khi thanh toán.", 1000)}\n\n` +
    `💰 Giá: **${dcMoney(p.price)}**\n🔢 Số lượng: **${qty}**\n` +
    `🎁 Mã CHAO10: **${promo ? "Đang bật, giảm 10% tối đa 15.000đ" : "Chưa bật"}**\n` +
    `🧾 Tổng thanh toán: **${dcMoney(total)}**` +
    (out ? "\n\n❌ **HẾT HÀNG**" : ""), out ? 0xed4245 : 0x57f287)],
    components: [
      dcRow(dcBtn(`dc:prod:${p.id}:${Math.max(1, qty - 1)}:${promo ? 1 : 0}`, "−", 2),
            dcBtn(`dc:prod:${p.id}:${Math.min(10, qty + 1)}:${promo ? 1 : 0}`, "+", 2),
            dcBtn(`dc:prod:${p.id}:${qty}:${promo ? 0 : 1}`,
                  promo ? "Tắt CHAO10" : "Bật CHAO10", promo ? 3 : 2, "🎁")),
      dcRow(dcBtn(`dc:buy:${p.id}:${qty}:${promo ? 1 : 0}`,
                  out ? "Hết hàng" : `Mua ngay ${dcMoney(total)}`, 3, "🛒"),
            dcBtn("dc:shop", "Chọn gói khác", 2, "🤖"))] };
}
async function dcBuyData(env, interaction, productId, qty, promo) {
  const data = await dcProducts(env);
  const p = (data.products || []).find(x => x.id === productId);
  if (!p) return dcProductData(env, productId, qty, promo);
  const total = dcPromoTotal(p.price, qty, promo);
  const { data: result } = await dcCall(env, handleBuy, interaction, {
    product_id: productId, name: p.name, price: total, qty, promo });
  if (!result.ok) {
    const text = result.error === "insufficient_vnd"
      ? `Ví còn **${dcMoney(result.balance)}**, cần **${dcMoney(result.price || total)}**.`
      : result.error === "out_of_stock" ? "Gói vừa hết hàng."
      : "Đơn chưa giao được, tiền đã được hoàn nếu đã trừ.";
    return { embeds: [dcEmbed("⚠️ Chưa mua được", text, 0xed4245)],
      components: [dcRow(dcBtn("dc:wallet", "Nạp tiền", 3, "💳"),
                         dcBtn("dc:shop", "Về Shop AI", 1, "🤖"))] };
  }
  const delivered = (result.delivered || []).join("\n");
  return { embeds: [dcEmbed("✅ Mua hàng thành công",
    `🧾 Mã đơn: **${result.order?.id || ""}**\n🤖 ${dcCut(p.name, 150)} x${qty}\n` +
    `💰 Đã thanh toán: **${dcMoney(total)}**\n💳 Ví còn: **${dcMoney(result.balance)}**\n\n` +
    (delivered ? "📦 **Thông tin giao hàng:**\n```\n" + dcCut(delivered, 2500) + "\n```"
               : "📦 Admin sẽ giao hàng thủ công cho bạn sớm nhất.") +
    (result.guide ? "\n\n📖 " + dcCut(result.guide, 800) : ""), 0x57f287)],
    components: [dcRow(dcBtn("dc:shop", "Mua thêm", 1, "🤖"),
                       dcBtn("dc:menu", "Menu", 2, "🏠"))] };
}
async function dcRentData(env, interaction, query = "") {
  const { data } = await dcCall(env, handleServices, interaction, { q: query });
  const services = data.services || [];
  const lines = services.slice(0, 15).map((s, i) =>
    `**${i + 1}. ${dcCut(s.name, 80)}** — ${dcMoney(s.price)}`).join("\n");
  const components = [];
  if (services.length)
    components.push(dcSelect("dc:rentservice", "Chọn dịch vụ thuê số",
      services.slice(0, 25).map(s => ({ label: dcCut(s.name, 100),
        value: String(s.id), description: dcMoney(s.price) + " / số" }))));
  components.push(dcRow(dcBtn("dc:rentsearch", "Tìm dịch vụ", 1, "🔎"),
                        dcBtn("dc:history", "Lịch sử", 2, "🧾"),
                        dcBtn("dc:menu", "Menu", 2, "🏠")));
  return { embeds: [dcEmbed("📱 Thuê số nhận mã OTP",
    `💳 Ví hiện có: **${dcMoney(data.balance)}**\n` +
    "⏱️ Chờ mã **5 phút**. Không có mã hoàn **100%** vào ví.\n\n" +
    (lines || "Chưa tìm thấy dịch vụ phù hợp."), 0x00b0f4)], components };
}
async function dcRentConfirmData(env, interaction, serviceId) {
  const { data } = await dcCall(env, handleServices, interaction, {});
  const svc = (data.services || []).find(s => String(s.id) === String(serviceId));
  if (!svc) return dcRentData(env, interaction);
  return { embeds: [dcEmbed("📱 Xác nhận thuê số",
    `Dịch vụ: **${dcCut(svc.name, 120)}**\nGiá: **${dcMoney(svc.price)}**\n` +
    `Ví hiện có: **${dcMoney(data.balance)}**\n\n` +
    "Số sẽ chờ mã trong **5 phút**. Không có mã, shop hoàn **100%**.", 0xfee75c)],
    components: [dcRow(dcBtn("dc:rentgo:" + svc.id, "Thuê ngay", 3, "📱"),
                       dcBtn("dc:rent", "Chọn dịch vụ khác", 2, "⬅️"))] };
}
function dcRentalData(rental, balance) {
  const status = rental.status;
  const title = status === "done" ? "✅ Đã nhận mã OTP"
    : status === "expired" ? "↩️ Không có mã, đã hoàn tiền" : "⏳ Đang chờ mã OTP";
  const desc = `📱 Dịch vụ: **${dcCut(rental.service, 120)}**\n` +
    `☎️ Số thuê: \`${rental.phone_local || rental.phone || ""}\`\n` +
    `💰 Đã trả: **${dcMoney(rental.paid)}**\n` +
    (status === "done" ? `🔑 Mã OTP: **\`${rental.code}\`**\n` : "") +
    (status === "waiting"
      ? "Bấm **Kiểm tra mã** sau khi bạn đã yêu cầu gửi OTP. Hết 5 phút không có mã sẽ tự hoàn khi kiểm tra.\n"
      : "") +
    (balance !== undefined ? `💳 Ví còn: **${dcMoney(balance)}**` : "");
  return { embeds: [dcEmbed(title, desc,
      status === "done" ? 0x57f287 : status === "expired" ? 0xfee75c : 0x00b0f4)],
    components: [dcRow(
      ...(status === "waiting"
        ? [dcBtn("dc:rentcheck:" + rental.id, "Kiểm tra mã", 3, "🔄")] : []),
      dcBtn("dc:rent", "Thuê số khác", 1, "📱"),
      dcBtn("dc:history", "Lịch sử", 2, "🧾"))] };
}
async function dcHistoryData(env, interaction) {
  const { data } = await dcCall(env, handleRentals, interaction);
  const rows = (data.rentals || []).slice(0, 10);
  const lines = rows.length ? rows.map(r =>
    `• **${dcCut(r.service, 60)}** — \`${r.phone_local || r.phone || ""}\` — ` +
    (r.status === "done" ? `mã \`${r.code}\``
      : r.status === "expired" ? "không mã, đã hoàn" : "đang chờ") +
    ` — ${dcMoney(r.paid)}`).join("\n") : "Bạn chưa thuê số nào.";
  const waiting = rows.find(r => r.status === "waiting");
  return { embeds: [dcEmbed("🧾 Lịch sử thuê số", lines, 0x00b0f4)],
    components: [dcRow(
      ...(waiting ? [dcBtn("dc:rentcheck:" + waiting.id, "Kiểm tra mã đang chờ", 3, "🔄")] : []),
      dcBtn("dc:rent", "Thuê số", 1, "📱"), dcBtn("dc:menu", "Menu", 2, "🏠"))] };
}
async function dcWalletData(env, interaction) {
  const [vnd, wallet] = await Promise.all([
    dcCall(env, handleVnd, interaction), dcCall(env, handleWallet, interaction)]);
  const txs = (vnd.data.transactions || []).slice(0, 8).map(t =>
    `• ${Number(t.amount) >= 0 ? "+" : ""}${dcMoney(t.amount)} — ${dcCut(t.reason, 70)}`)
    .join("\n");
  return { embeds: [dcEmbed("💳 Ví Tmmo Thuê Số",
    `💰 Số dư tiền: **${dcMoney(vnd.data.balance)}**\n` +
    `✨ Token ASTRAL: **${Number(wallet.data.balance || 0).toLocaleString("vi-VN")}**\n\n` +
    (txs ? "**Giao dịch gần nhất**\n" + txs : "Chưa có giao dịch tiền."), 0x57f287)],
    components: [
      dcRow(dcBtn("dc:nap:10000", "Nạp 10k", 3), dcBtn("dc:nap:20000", "Nạp 20k", 3),
            dcBtn("dc:nap:50000", "Nạp 50k", 3), dcBtn("dc:nap:100000", "Nạp 100k", 3)),
      dcRow(dcBtn("dc:napcustom", "Số tiền khác", 1, "✏️"),
            dcBtn("dc:topupcheck", "Kiểm tra nạp", 2, "🔄"),
            dcBtn("dc:menu", "Menu", 2, "🏠"))] };
}
async function dcBankConfig(env) {
  if (env.BANK_SHORT && env.BANK_ACCOUNT)
    return { bank: env.BANK_SHORT, acc: env.BANK_ACCOUNT,
             name: env.BANK_ACCOUNT_NAME || "" };
  try {
    await ensureTables(env.DB);
    const row = await env.DB.prepare(
      "SELECT value FROM meta WHERE key = 'discord_bank_config'").first();
    if (row && row.value) return JSON.parse(row.value);
  } catch {}
  return {};
}
async function dcNapData(env, interaction, amount) {
  amount = Math.max(1000, Math.min(100000000, Math.trunc(Number(amount) || 0)));
  const cfg = await dcBankConfig(env);
  const user = dcUser(interaction);
  const des = "NAPDC" + user.id;
  if (!cfg.bank || !cfg.acc)
    return { embeds: [dcEmbed("⚠️ Chưa cấu hình QR nạp tiền",
      "Admin đang cập nhật thông tin nhận tiền. Bạn liên hệ hỗ trợ nhé.", 0xed4245)],
      components: [dcRow(dcBtn("dc:support", "Hỗ trợ", 1, "🆘"))] };
  const qr = "https://qr.sepay.vn/img?" + new URLSearchParams({
    bank: cfg.bank, acc: cfg.acc, template: "compact",
    amount: String(amount), des }).toString();
  return { embeds: [dcEmbed("🏦 Nạp tiền vào ví Discord",
    `Số tiền: **${dcMoney(amount)}**\nNgân hàng: **${cfg.bank}**\n` +
    (cfg.name ? `Chủ tài khoản: **${cfg.name}**\n` : "") +
    `Nội dung chuyển khoản: **\`${des}\`**\n\n` +
    "Quét QR để chuyển đúng số tiền và nội dung. Chuyển xong bấm **Kiểm tra nạp**, tiền tự vào ví Discord.",
    0x57f287, null, qr)],
    components: [dcRow(dcBtn("dc:topupcheck", "Kiểm tra nạp", 3, "🔄"),
                       dcBtn("dc:wallet", "Xem ví", 2, "💳"))] };
}
async function dcShopeeData(env, interaction, tab = "new") {
  const { data } = await dcCall(env, handleShopee, interaction);
  const rows = (tab === "old" ? data.old : data.new) || [];
  const lines = rows.slice(0, 12).map(x =>
    `• \`${x.code}\` — giảm **${x.amount || ""}** từ ${x.min_spend || "0đ"}` +
    (x.campaign ? ` — ${dcCut(x.campaign, 60)}` : "")).join("\n");
  return { embeds: [dcEmbed(tab === "old"
      ? "🎟️ Mã Shopee người cũ" : "🎟️ Mã Shopee người mới",
    (lines || "Hiện chưa có mã trong mục này.") +
    "\n\nMã có lượt dùng giới hạn và điều kiện tài khoản. Lưu mã sớm trong Shopee.",
    0xee4d2d)],
    components: [dcRow(dcBtn("dc:shopee:new", "Người mới", tab === "new" ? 3 : 2),
                       dcBtn("dc:shopee:old", "Người cũ", tab === "old" ? 3 : 2),
                       dcBtn("dc:menu", "Menu", 2, "🏠"))] };
}
async function dcAiState(env, uid) {
  try {
    await ensureTables(env.DB);
    const row = await env.DB.prepare("SELECT value FROM meta WHERE key = ?")
      .bind("discord_ai_" + uid).first();
    if (row && row.value) return JSON.parse(row.value);
  } catch {}
  return { model: "claude", history: [] };
}
async function dcSaveAiState(env, uid, state) {
  await ensureTables(env.DB);
  await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) " +
    "ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind("discord_ai_" + uid, JSON.stringify(state)).run();
}
const DC_MODELS = { claude: "Claude Opus 5.5", gpt: "GPT-6.3 Astra",
                    deepseek: "DeepSeek" };
async function dcAiHomeData(env, interaction) {
  const state = await dcAiState(env, dcUser(interaction).id);
  return { embeds: [dcEmbed("✨ Chat AI ASTRAL",
    `Mô hình đang chọn: **${DC_MODELS[state.model] || DC_MODELS.claude}**\n` +
    "Bấm **Đặt câu hỏi** để chat. Bot nhớ tối đa 12 lượt gần nhất.", 0x9b59b6)],
    components: [
      dcSelect("dc:aimodel", "Chọn mô hình AI", Object.entries(DC_MODELS)
        .map(([value, label]) => ({ label, value }))),
      dcRow(dcBtn("dc:aiask", "Đặt câu hỏi", 1, "💬"),
            dcBtn("dc:aiclear", "Xóa ngữ cảnh", 2, "🧹"),
            dcBtn("dc:menu", "Menu", 2, "🏠"))] };
}
async function dcAiAnswerData(env, interaction, prompt, model) {
  const uid = String(dcUser(interaction).id);
  const state = await dcAiState(env, uid);
  if (model && DC_MODELS[model]) state.model = model;
  const { data } = await dcCall(env, handleChat, interaction, {
    prompt, model: state.model, history: state.history || [],
    system: "Bạn là ASTRAL AI của Tmmo Thuê Số. Trả lời tiếng Việt rõ ràng, hữu ích. " +
            "Dùng Markdown Discord vừa phải, không bịa giá hoặc tồn kho.",
    max_tokens: 1200, level: 1 });
  if (!data.reply) {
    const text = data.error === "insufficient_tokens"
      ? `Bạn còn **${Number(data.balance || 0).toLocaleString("vi-VN")} Token**, chưa đủ cho câu hỏi này.`
      : "AI đang bận hoặc chưa cấu hình xong. Bạn thử lại sau ít phút nhé.";
    return { embeds: [dcEmbed("⚠️ AI chưa trả lời được", text, 0xed4245)],
      components: [dcRow(dcBtn("dc:ai", "Về Chat AI", 1, "✨"))] };
  }
  state.history = [...(state.history || []),
    { role: "me", text: dcCut(prompt, 2000) },
    { role: "ai", text: dcCut(data.reply, 3000) }].slice(-12);
  await dcSaveAiState(env, uid, state);
  return { embeds: [dcEmbed("✨ " + (DC_MODELS[state.model] || "ASTRAL AI"),
    dcCut(data.reply, 3900) +
    (data.balance !== undefined
      ? `\n\n✨ Token còn: **${Number(data.balance).toLocaleString("vi-VN")}**` : ""),
    0x9b59b6)],
    components: [dcRow(dcBtn("dc:aiask", "Hỏi tiếp", 1, "💬"),
                       dcBtn("dc:aiclear", "Xóa ngữ cảnh", 2, "🧹"),
                       dcBtn("dc:menu", "Menu", 2, "🏠"))] };
}
function dcSupportData(interaction) {
  const user = dcUser(interaction);
  return { embeds: [dcEmbed("🆘 Hỗ trợ Tmmo Thuê Số",
    `Discord ID của bạn: **\`${user.id}\`**\n\n` +
    "Khi cần hỗ trợ đơn hàng, thuê số hoặc nạp tiền, gửi admin mã đơn và Discord ID này. " +
    "Không gửi mật khẩu tài khoản cho bất kỳ ai.", 0xfee75c)],
    components: [dcRow(dcBtn("dc:menu", "Về menu", 1, "🏠"))] };
}
const hexBytes = hex => new Uint8Array(
  (String(hex).match(/.{1,2}/g) || []).map(x => parseInt(x, 16)));
export async function verifyDiscordSignature(publicKey, signature, timestamp, rawBody) {
  try {
    const key = await crypto.subtle.importKey(
      "raw", hexBytes(publicKey), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify(
      { name: "Ed25519" }, key, hexBytes(signature),
      new TextEncoder().encode(String(timestamp) + rawBody));
  } catch { return false; }
}
async function handleDiscordInteraction(request, env, ctx) {
  const raw = await request.text();
  const signature = request.headers.get("X-Signature-Ed25519") || "";
  const timestamp = request.headers.get("X-Signature-Timestamp") || "";
  const publicKey = env.DISCORD_PUBLIC_KEY || DISCORD_PUBLIC_KEY;
  if (!await verifyDiscordSignature(publicKey, signature, timestamp, raw))
    return new Response("invalid request signature", { status: 401 });
  let interaction;
  try { interaction = JSON.parse(raw); }
  catch { return new Response("bad json", { status: 400 }); }
  const reply = obj => new Response(JSON.stringify(obj),
    { headers: { "Content-Type": "application/json" } });
  if (interaction.type === 1) return reply({ type: 1 });
  const user = dcUser(interaction);
  if (!user.id) return reply(dcMsg({ content: "Không đọc được tài khoản Discord." }));
  // Tạo ví Discord ngay lần đầu tương tác để báo khách mới cho admin.
  if (env.DB) await ensureUser(env.DB, "discord:" + user.id, dcName(user), env)
    .catch(() => {});

  if (interaction.type === 2) {
    const name = interaction.data.name;
    const opts = dcOptions(interaction);
    if (name === "menu") return reply(dcMsg(dcMenuData()));
    if (name === "shop")
      return reply(dcDefer(ctx, interaction,
        () => dcShopData(env, "all", 0, String(opts.tu_khoa || ""))));
    if (name === "thueso")
      return reply(dcDefer(ctx, interaction,
        () => dcRentData(env, interaction, String(opts.dich_vu || ""))));
    if (name === "lich-su")
      return reply(dcDefer(ctx, interaction, () => dcHistoryData(env, interaction)));
    if (name === "vi")
      return reply(dcDefer(ctx, interaction, () => dcWalletData(env, interaction)));
    if (name === "nap")
      return reply(dcDefer(ctx, interaction,
        () => opts.so_tien ? dcNapData(env, interaction, opts.so_tien)
                           : dcWalletData(env, interaction)));
    if (name === "ma-shopee")
      return reply(dcDefer(ctx, interaction,
        () => dcShopeeData(env, interaction, "new")));
    if (name === "ai") {
      if (opts.cau_hoi)
        return reply(dcDefer(ctx, interaction,
          () => dcAiAnswerData(env, interaction, String(opts.cau_hoi),
                               String(opts.mo_hinh || ""))));
      if (opts.mo_hinh) {
        const state = await dcAiState(env, user.id);
        state.model = String(opts.mo_hinh);
        await dcSaveAiState(env, user.id, state);
      }
      return reply(dcMsg(await dcAiHomeData(env, interaction)));
    }
    if (name === "ai-xoa") {
      await dcSaveAiState(env, user.id, { model: "claude", history: [] });
      return reply(dcMsg({ embeds: [dcEmbed("🧹 Đã xóa ngữ cảnh",
        "Chat AI sẽ bắt đầu cuộc trò chuyện mới.", 0x57f287)],
        components: [dcRow(dcBtn("dc:ai", "Chat AI", 1, "✨"))] }));
    }
    if (name === "id")
      return reply(dcMsg({ embeds: [dcEmbed("🆔 Discord ID",
        "ID của bạn: **\`" + user.id + "\`**", 0x00b0f4)] }));
    if (name === "hotro") return reply(dcMsg(dcSupportData(interaction)));
  }

  if (interaction.type === 3 || interaction.type === 5) {
    const customId = String(interaction.data.custom_id || "");
    const values = interaction.data.values || [];
    const modalValue = () => {
      const row = (interaction.data.components || [])[0] || {};
      return String(((row.components || [])[0] || {}).value || "").trim();
    };
    if (customId === "dc:menu") return reply(dcUpdate(dcMenuData()));
    if (customId === "dc:support") return reply(dcUpdate(dcSupportData(interaction)));
    if (customId === "dc:shopsearch")
      return reply(dcModal("dc:shopsearch:submit", "Tìm gói AI",
        "Từ khóa", "Ví dụ: ChatGPT Plus", 1));
    if (customId === "dc:shopsearch:submit")
      return reply(dcDefer(ctx, interaction,
        () => dcShopData(env, "all", 0, modalValue()), true));
    if (customId === "dc:rentsearch")
      return reply(dcModal("dc:rentsearch:submit", "Tìm dịch vụ thuê số",
        "Tên dịch vụ", "Ví dụ: Shopee", 1));
    if (customId === "dc:rentsearch:submit")
      return reply(dcDefer(ctx, interaction,
        () => dcRentData(env, interaction, modalValue()), true));
    if (customId === "dc:napcustom")
      return reply(dcModal("dc:napcustom:submit", "Nạp tiền vào ví",
        "Số tiền VNĐ", "Ví dụ: 50000", 1));
    if (customId === "dc:napcustom:submit") {
      const amount = Number(modalValue().replace(/[^0-9]/g, ""));
      return reply(dcDefer(ctx, interaction,
        () => dcNapData(env, interaction, amount), true));
    }
    if (customId === "dc:aiask")
      return reply(dcModal("dc:aiask:submit", "Hỏi ASTRAL AI",
        "Câu hỏi", "Nhập câu hỏi của bạn...", 2));
    if (customId === "dc:aiask:submit")
      return reply(dcDefer(ctx, interaction,
        () => dcAiAnswerData(env, interaction, modalValue(), ""), true));
    if (customId === "dc:shop")
      return reply(dcDefer(ctx, interaction, () => dcShopData(env), true));
    if (customId.startsWith("dc:shopcat:"))
      return reply(dcDefer(ctx, interaction,
        () => dcShopData(env, String(values[0] || "all"), 0,
                         dcUnb64(customId.split(":")[2] || "")), true));
    if (customId.startsWith("dc:shop:")) {
      const [, , cat, page, q] = customId.split(":");
      return reply(dcDefer(ctx, interaction,
        () => dcShopData(env, cat || "all", Number(page) || 0, dcUnb64(q || "")), true));
    }
    if (customId === "dc:product")
      return reply(dcDefer(ctx, interaction,
        () => dcProductData(env, String(values[0] || "")), true));
    if (customId.startsWith("dc:prod:")) {
      const parts = customId.split(":");
      return reply(dcDefer(ctx, interaction,
        () => dcProductData(env, parts[2], Number(parts[3]) || 1, parts[4] === "1"), true));
    }
    if (customId.startsWith("dc:buy:")) {
      const parts = customId.split(":");
      return reply(dcDefer(ctx, interaction,
        () => dcBuyData(env, interaction, parts[2], Number(parts[3]) || 1,
                        parts[4] === "1"), true));
    }
    if (customId === "dc:rent")
      return reply(dcDefer(ctx, interaction, () => dcRentData(env, interaction), true));
    if (customId === "dc:rentservice")
      return reply(dcDefer(ctx, interaction,
        () => dcRentConfirmData(env, interaction, values[0]), true));
    if (customId.startsWith("dc:rentgo:")) {
      const serviceId = Number(customId.split(":")[2]);
      return reply(dcDefer(ctx, interaction, async () => {
        const { data } = await dcCall(env, handleRent, interaction,
          { service_id: serviceId });
        if (!data.ok)
          return { embeds: [dcEmbed("⚠️ Chưa thuê được số",
            data.error === "insufficient_vnd"
              ? `Ví còn **${dcMoney(data.balance)}**, cần **${dcMoney(data.price)}**.`
              : "Nguồn số đang lỗi, tiền đã được hoàn nếu đã trừ.", 0xed4245)],
            components: [dcRow(dcBtn("dc:wallet", "Nạp tiền", 3, "💳"),
                               dcBtn("dc:rent", "Thử lại", 1, "📱"))] };
        return dcRentalData(data.rental, data.balance);
      }, true));
    }
    if (customId.startsWith("dc:rentcheck:")) {
      const id = Number(customId.split(":")[2]);
      return reply(dcDefer(ctx, interaction, async () => {
        const { data } = await dcCall(env, handleRentalCheck, interaction, { id });
        if (!data.rental)
          return { embeds: [dcEmbed("⚠️ Không tìm thấy lượt thuê",
            "Lượt thuê này không còn trong lịch sử của bạn.", 0xed4245)],
            components: [dcRow(dcBtn("dc:rent", "Thuê số", 1, "📱"))] };
        return dcRentalData(data.rental, data.balance);
      }, true));
    }
    if (customId === "dc:history")
      return reply(dcDefer(ctx, interaction, () => dcHistoryData(env, interaction), true));
    if (customId === "dc:wallet")
      return reply(dcDefer(ctx, interaction, () => dcWalletData(env, interaction), true));
    if (customId.startsWith("dc:nap:"))
      return reply(dcDefer(ctx, interaction,
        () => dcNapData(env, interaction, Number(customId.split(":")[2])), true));
    if (customId === "dc:topupcheck")
      return reply(dcDefer(ctx, interaction, async () => {
        const { data } = await dcCall(env, handleTopupCheck, interaction);
        const wallet = await dcWalletData(env, interaction);
        if (Number(data.credited) > 0)
          wallet.embeds[0].description =
            `🎉 Đã cộng **${dcMoney(data.credited)}** vào ví!\n\n` +
            wallet.embeds[0].description;
        return wallet;
      }, true));
    if (customId.startsWith("dc:shopee:"))
      return reply(dcDefer(ctx, interaction,
        () => dcShopeeData(env, interaction, customId.split(":")[2] || "new"), true));
    if (customId === "dc:ai")
      return reply(dcUpdate(await dcAiHomeData(env, interaction)));
    if (customId === "dc:aimodel")
      return reply(dcDefer(ctx, interaction, async () => {
        const state = await dcAiState(env, user.id);
        state.model = String(values[0] || "claude");
        await dcSaveAiState(env, user.id, state);
        return dcAiHomeData(env, interaction);
      }, true));
    if (customId === "dc:aiclear")
      return reply(dcDefer(ctx, interaction, async () => {
        await dcSaveAiState(env, user.id, { model: "claude", history: [] });
        return dcAiHomeData(env, interaction);
      }, true));
  }
  return reply(dcMsg(dcMenuData()));
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "POST") return json({ error: "method" }, 405);
    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    if (path === "/discord/interactions")
      return await handleDiscordInteraction(request, env, ctx);
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
    try {
      if (path === "/" || path === "/chat") return await handleChat(request, env, body);
      if (path === "/wallet") return await handleWallet(env, body, request);
      if (path === "/gift/redeem") return await handleGiftRedeem(env, body, request);
      if (path === "/services") return await handleServices(env, body, request);
      if (path === "/rent") return await handleRent(env, body, request);
      if (path === "/rentals") return await handleRentals(env, body, request);
      if (path === "/rental/check") return await handleRentalCheck(env, body, request);
      if (path === "/vnd") return await handleVnd(env, body, request);
      if (path === "/topup/check") return await handleTopupCheck(env, body, request);
      if (path === "/shopee") return await handleShopee(env, body, request);
      if (path === "/buy") return await handleBuy(env, body, request);
      if (path === "/products") return await handleProducts(env, body);
      if (path.startsWith("/admin/")) return await handleAdmin(request, env, body, path);
      return json({ error: "not_found" }, 404);
    } catch (e) {
      return json({ error: "server" }, 500);
    }
  },
};
