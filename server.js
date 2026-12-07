// こやま内科クリニック 予約サイト用サーバー（追加インストール不要・Node.jsのみ）
// 起動: node server.js  →  http://localhost:8843/  （管理画面は /admin.html）
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 8843;
const DATA_DIR = path.join(ROOT, "data");
const F_BOOK = path.join(DATA_DIR, "bookings.json");
const F_SET = path.join(DATA_DIR, "settings.json");
const F_CONF = path.join(ROOT, "config.json");

fs.mkdirSync(DATA_DIR, { recursive: true });
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return d; } };
const writeJson = (f, v) => { const t = f + ".tmp"; fs.writeFileSync(t, JSON.stringify(v, null, 2)); fs.renameSync(t, f); };

// 管理パスワード：初回起動時に自動生成して config.json に保存（変更はこのファイルを書き換える）
let conf = readJson(F_CONF, null);
if (!conf || !conf.adminPassword) {
  conf = { adminPassword: crypto.randomBytes(6).toString("base64url") };
  writeJson(F_CONF, conf);
}
const tokens = new Map(); // token -> 期限
const TOKEN_MS = 12 * 60 * 60 * 1000;

const getBookings = () => readJson(F_BOOK, []);
const getSettings = () => Object.assign({ closed: [], capacity: 1 }, readJson(F_SET, {}));

const pad = n => String(n).padStart(2, "0");
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + "T00:00:00"));
const isTime = s => /^\d{2}:\d{2}$/.test(s);
function slotsFor(dateStr) { // 診療時間（最終受付は終了15分前）
  const w = new Date(dateStr + "T00:00:00").getDay();
  const mk = (a, b) => { const r = []; for (let m = a; m <= b; m += 30) r.push(pad(Math.floor(m / 60)) + ":" + pad(m % 60)); return r; };
  if (w === 0) return [];
  if (w === 4 || w === 6) return mk(540, 750);
  return mk(540, 720).concat(mk(840, 1050));
}
function fullMap(list, cap) {
  const c = {}, full = {};
  for (const b of list) { if (b.status === "cancelled") continue; const k = b.date + " " + b.time; c[k] = (c[k] || 0) + 1; }
  for (const k in c) if (c[k] >= cap) { const [d, t] = k.split(" "); (full[d] = full[d] || []).push(t); }
  return full;
}
const todayStr = () => { const d = new Date(); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); };
const str = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
function newRecord(b, source) {
  return {
    id: crypto.randomBytes(8).toString("hex"),
    ref: "K" + crypto.randomInt(100000, 1000000),
    createdAt: new Date().toISOString(), status: source === "web" ? "new" : "confirmed", source,
    place: b.place === "online" ? "online" : "clinic", visit: b.visit === "follow" ? "follow" : "first",
    date: b.date, time: b.time,
    name: str(b.name, 80), dob: isDate(b.dob) ? b.dob : "", phone: str(b.phone, 30), email: str(b.email, 120),
    jp: ["jp0", "jp1", "jp2"].includes(b.jp) ? b.jp : "", lang: ["en", "zh", "ko", "vi", "ja"].includes(b.lang) ? b.lang : "",
    note: str(b.note, 1000), memo: str(b.memo, 1000)
  };
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon" };
const send = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
function body(req) {
  return new Promise((ok, ng) => {
    let s = "", n = 0;
    req.on("data", c => { n += c.length; if (n > 50000) { ng(new Error("too large")); req.destroy(); } else s += c; });
    req.on("end", () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { ng(e); } });
    req.on("error", ng);
  });
}
function authed(req) {
  const t = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const exp = tokens.get(t);
  if (!exp || exp < Date.now()) { tokens.delete(t); return false; }
  return true;
}

async function api(req, res, p) {
  const m = req.method;
  if (p === "/api/ping") return send(res, 200, { ok: true });

  if (p === "/api/availability" && m === "GET") {
    const s = getSettings();
    return send(res, 200, { closed: s.closed, full: fullMap(getBookings(), s.capacity) });
  }

  if (p === "/api/bookings" && m === "POST") { // 患者さんからの予約
    const b = await body(req), s = getSettings();
    if (!str(b.name, 80) || !str(b.phone, 30) || !/^\S+@\S+\.\S+$/.test(str(b.email, 120)) || !isDate(b.date) || !isTime(b.time) || !isDate(b.dob)) return send(res, 400, { error: "invalid" });
    const age = (Date.now() - new Date(b.dob + "T00:00:00")) / (365.2425 * 864e5);
    if (age < 20) return send(res, 400, { error: "age" });
    if (b.date <= todayStr() || s.closed.includes(b.date) || !slotsFor(b.date).includes(b.time)) return send(res, 409, { error: "full" });
    const list = getBookings();
    if ((fullMap(list, s.capacity)[b.date] || []).includes(b.time)) return send(res, 409, { error: "full" });
    const rec = newRecord(b, "web");
    list.push(rec); writeJson(F_BOOK, list);
    return send(res, 200, { booking: { ref: rec.ref, date: rec.date, time: rec.time } });
  }

  if (p === "/api/login" && m === "POST") {
    const b = await body(req);
    const a = Buffer.from(String(b.password || "")), c = Buffer.from(conf.adminPassword);
    if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) return send(res, 401, { error: "password" });
    const t = crypto.randomBytes(24).toString("hex");
    tokens.set(t, Date.now() + TOKEN_MS);
    return send(res, 200, { token: t });
  }

  if (p.startsWith("/api/admin/")) {
    if (!authed(req)) return send(res, 401, { error: "auth" });
    if (p === "/api/admin/bookings" && m === "GET") return send(res, 200, { bookings: getBookings() });
    if (p === "/api/admin/bookings" && m === "POST") { // 電話予約などを手入力
      const b = await body(req);
      if (!str(b.name, 80) || !isDate(b.date) || !isTime(b.time)) return send(res, 400, { error: "invalid" });
      const list = getBookings(), rec = newRecord(b, "staff");
      list.push(rec); writeJson(F_BOOK, list);
      return send(res, 200, { booking: rec });
    }
    const mm = p.match(/^\/api\/admin\/bookings\/([0-9a-f]+)$/);
    if (mm) {
      const list = getBookings(), i = list.findIndex(x => x.id === mm[1]);
      if (i < 0) return send(res, 404, { error: "notfound" });
      if (m === "PATCH") {
        const b = await body(req), r = list[i];
        if (["new", "confirmed", "done", "cancelled"].includes(b.status)) r.status = b.status;
        if (isDate(b.date)) r.date = b.date;
        if (isTime(b.time)) r.time = b.time;
        if (b.memo != null) r.memo = str(b.memo, 1000);
        r.updatedAt = new Date().toISOString();
        writeJson(F_BOOK, list);
        return send(res, 200, { booking: r });
      }
      if (m === "DELETE") { list.splice(i, 1); writeJson(F_BOOK, list); return send(res, 200, { ok: true }); }
    }
    if (p === "/api/admin/settings" && m === "GET") return send(res, 200, { settings: getSettings() });
    if (p === "/api/admin/settings" && m === "PUT") {
      const b = await body(req);
      const s = { closed: [...new Set((b.closed || []).filter(isDate))].sort(), capacity: Math.min(20, Math.max(1, parseInt(b.capacity, 10) || 1)) };
      writeJson(F_SET, s);
      return send(res, 200, { settings: s });
    }
  }
  send(res, 404, { error: "notfound" });
}

http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (p.startsWith("/api/")) return api(req, res, p).catch(() => send(res, 400, { error: "invalid" }));
  if (p === "/") p = "/index.html";
  const file = path.normalize(path.join(ROOT, p));
  const rel = path.relative(ROOT, file);
  // 予約データ・設定・サーバー本体は外から見えないようにする
  if (rel.startsWith("..") || path.isAbsolute(rel) || /^(data|\.git|\.claude)(\/|$)/.test(rel) || /^\./.test(path.basename(rel)) || ["config.json", "server.js"].includes(rel) || !MIME[path.extname(file)]) { res.writeHead(404); return res.end("Not found"); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)], "Cache-Control": "no-cache" });
    res.end(buf);
  });
}).listen(PORT, () => {
  console.log("\n  こやま内科クリニック 予約サイト 起動中");
  console.log("  予約サイト : http://localhost:" + PORT + "/");
  console.log("  管理画面   : http://localhost:" + PORT + "/admin.html");
  console.log("  管理パスワード : " + conf.adminPassword + "   （変更は config.json を書き換え）");
  console.log("  終了するにはこのウィンドウを閉じてください\n");
});
