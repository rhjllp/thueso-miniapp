// Máy chủ AI + ví Token riêng cho Mini App ASTRAL AI (Cloudflare Worker + D1, miễn phí).
// Secret cần thêm trong Settings -> Variables and Secrets:
//   FOSTA_KEY    = key Fosta (Claude Opus 5.5 + GPT-6.3 Astra)
//   OPENAI_KEY   = key OpenAI chính hãng (ChatGPT Limited 6.3)
//   BOT_TOKEN    = token bot Telegram (xác thực initData Mini App)
//   ADMIN_SECRET = chuỗi bí mật dài tự đặt (quản trị ví Token)
//   GROQ_KEY     = (tùy chọn) key Groq free cho mức Rất cao trả lời ngay
// Binding D1 tên DB gắn vào database thueso-db. Xem WORKER_SETUP.md.
// Không có DB/BOT_TOKEN thì chat chạy như cũ, không trừ Token.
const MODELS = {
  claude: { url: "https://codex.fosta.app/v1/chat/completions",
            model: "claude-opus-5-5", key: "FOSTA_KEY" },
  gpt: { url: "https://codex.fosta.app/v1/chat/completions",
         model: "gpt-6.3-astra", key: "FOSTA_KEY" },
  limited: { url: "https://api.openai.com/v1/chat/completions",
             model: "gpt-4o-mini", key: "OPENAI_KEY" },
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
  ]);
  tablesReady = true;
}
async function ensureUser(db, uid, name) {
  await ensureTables(db);
  const ins = await db.prepare(
    "INSERT OR IGNORE INTO users (uid, name, balance, total_used, created_at) " +
    "VALUES (?, ?, ?, 0, ?)").bind(uid, name || "", WELCOME_TOKENS, nowSec()).run();
  if (ins.meta && ins.meta.changes > 0) {
    await db.prepare(
      "INSERT INTO transactions (uid, amount, kind, reason, balance_after, created_at) " +
      "VALUES (?, ?, 'welcome', ?, ?, ?)")
      .bind(uid, WELCOME_TOKENS, "Token chào mừng", WELCOME_TOKENS, nowSec()).run();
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
async function authUser(env, body) {
  if (!env.DB || !env.BOT_TOKEN) return { error: "wallet_not_configured", status: 501 };
  const u = await verifyInitData(body && body.initData, env.BOT_TOKEN);
  if (!u) return { error: "invalid_init_data", status: 401 };
  const user = await ensureUser(env.DB, u.uid, u.name);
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
  return res.ok && reply ? reply : null;
}
async function handleChat(request, env, body) {
  const prompt = String(body.prompt || "").slice(0, 6000);
  if (!prompt) return json({ error: "empty" }, 400);
  const system = String(body.system || "").slice(0, 2000);
  const history = (Array.isArray(body.history) ? body.history : []).slice(-12);
  const maxTokens = Math.min(3000, Math.max(1, Number(body.max_tokens) || 1000));

  // Ví Token chỉ bật khi có initData + DB + BOT_TOKEN; còn lại chạy như cũ.
  let walletUser = null;
  const inputChars = prompt.length + system.length +
    history.reduce((s, h) => s + String(h.text || "").length, 0);
  if (body.initData && env.DB && env.BOT_TOKEN) {
    const auth = await authUser(env, body);
    if (auth.error) return json({ error: auth.error }, auth.status);
    walletUser = auth.user;
    const estimate = Math.ceil(inputChars / 4) + maxTokens;
    if (walletUser.balance < estimate)
      return json({ error: "insufficient_tokens", balance: walletUser.balance,
                    estimate }, 402);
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

  const cfg = MODELS[body.model] || MODELS.claude;
  let reply = null;
  // Rất cao = trả lời ngay: Groq siêu nhanh trước nếu có GROQ_KEY (không ảnh).
  if ((body.level === 3 || body.level === "xhigh") && !hasImage && env.GROQ_KEY)
    reply = await callModel(GROQ, env, messages, Math.min(1500, maxTokens), false)
      .catch(() => null);
  if (!reply)
    reply = await callModel(cfg, env, messages, maxTokens, body.model === "limited")
      .catch(() => null);
  if (!reply) return json({ error: "upstream" }, 502);

  if (!walletUser) return json({ reply });
  let used = Math.max(1, Math.ceil(inputChars / 4) + Math.ceil(reply.length / 4));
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
              String(body.model || "claude"), balance);
  return json({ reply, balance, used_tokens: used });
}

/* ---------- Ví + gift code ---------- */
async function handleWallet(env, body) {
  const auth = await authUser(env, body);
  if (auth.error) return json({ error: auth.error }, auth.status);
  const txs = await env.DB.prepare(
    "SELECT amount, kind, reason, balance_after, created_at FROM transactions " +
    "WHERE uid = ? ORDER BY id DESC LIMIT 20").bind(auth.user.uid).all();
  return json({ uid: auth.user.uid, name: auth.user.name,
                balance: auth.user.balance, total_used: auth.user.total_used,
                transactions: txs.results || [] });
}
async function handleGiftRedeem(env, body) {
  const auth = await authUser(env, body);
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
  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "POST") return json({ error: "method" }, 405);
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/" || path === "/chat") return await handleChat(request, env, body);
      if (path === "/wallet") return await handleWallet(env, body);
      if (path === "/gift/redeem") return await handleGiftRedeem(env, body);
      if (path.startsWith("/admin/")) return await handleAdmin(request, env, body, path);
      return json({ error: "not_found" }, 404);
    } catch (e) {
      return json({ error: "server" }, 500);
    }
  },
};
