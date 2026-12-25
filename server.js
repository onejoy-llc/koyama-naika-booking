// こやま内科クリニック 予約サイト用サーバー（追加インストール不要・Node.jsのみ）
// 起動: node server.js  →  http://localhost:8843/  （管理画面は /admin.html）
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const tls = require("tls");
const net = require("net");

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 8843;
const HOST = process.env.HOST || undefined;      // サーバーに置くときは 127.0.0.1（https の中継だけが入口になる）
const PROXY = process.env.PROXY === "1";         // https の中継（Caddy）の後ろで動かすとき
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
  conf = { adminPassword: crypto.randomBytes(PROXY ? 12 : 6).toString("base64url") };
  writeJson(F_CONF, conf);
}
const tokens = new Map(); // token -> 期限
const TOKEN_MS = 12 * 60 * 60 * 1000;

const getBookings = () => readJson(F_BOOK, []);

// ---- 回数の制限（パスワードの総当たり・いたずら予約を防ぐ）----
const hits = new Map(); // 種類:接続元 -> 時刻の一覧
const ipOf = req => (PROXY && String(req.headers["x-forwarded-for"] || "").split(",").pop().trim()) || req.socket.remoteAddress || "";
const recent = (key, ms) => { const now = Date.now(), a = (hits.get(key) || []).filter(t => now - t < ms); if (a.length) hits.set(key, a); else hits.delete(key); return a.length; };
const hit = key => { const a = hits.get(key) || []; a.push(Date.now()); hits.set(key, a); };
setInterval(() => { for (const k of [...hits.keys()]) recent(k, 60 * 60 * 1000); }, 10 * 60 * 1000).unref();

// ---- 予約データの控え（1日1つ・30日分を data/backup に残す）----
const DIR_BK = path.join(DATA_DIR, "backup");
function backup() {
  try {
    if (!fs.existsSync(F_BOOK)) return;
    fs.mkdirSync(DIR_BK, { recursive: true });
    const d = new Date(), day = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
    fs.copyFileSync(F_BOOK, path.join(DIR_BK, "bookings-" + day + ".json"));
    const old = fs.readdirSync(DIR_BK).filter(f => /^bookings-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - 30))) fs.unlinkSync(path.join(DIR_BK, f));
  } catch (e) { console.error("控えを作れませんでした：" + e.message); }
}
backup(); setInterval(backup, 3 * 60 * 60 * 1000).unref();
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
const dayStr = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); };
const str = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
// 問診票（予約サイトで患者さんが入力）
const yn = v => (v === "yes" || v === "no" ? v : "");
function cleanQ(q) {
  if (!q || typeof q !== "object") return null;
  const num = (v, a, b) => { const n = Math.round(parseFloat(v) * 10) / 10; return n >= a && n <= b ? n : ""; };
  const o = {
    kana: str(q.kana, 80), address: str(q.address, 200), chat: str(q.chat, 80),
    height: num(q.height, 100, 250), weight: num(q.weight, 25, 400),
    cond: yn(q.cond), condText: str(q.condText, 500), med: yn(q.med), medText: str(q.medText, 500),
    allergy: yn(q.allergy), allergyText: str(q.allergyText, 500),
    glp1: yn(q.glp1), glp1Blood: yn(q.glp1Blood), glp1Issue: yn(q.glp1Issue)
  };
  if (o.cond !== "yes") o.condText = ""; if (o.med !== "yes") o.medText = ""; if (o.allergy !== "yes") o.allergyText = "";
  if (o.glp1 !== "yes") o.glp1Blood = ""; if (o.glp1Blood !== "yes") o.glp1Issue = "";
  return o;
}
const qComplete = q => !!(q && q.kana && q.address && q.height && q.weight && q.cond && q.med && q.allergy && q.glp1);
function newRecord(b, source) {
  return {
    id: crypto.randomBytes(8).toString("hex"),
    ref: "K" + crypto.randomInt(100000, 1000000),
    createdAt: new Date().toISOString(), status: source === "web" ? "new" : "confirmed", source,
    place: b.place === "online" ? "online" : "clinic", visit: b.visit === "follow" ? "follow" : "first",
    date: b.date, time: b.time,
    name: str(b.name, 80), dob: isDate(b.dob) ? b.dob : "", phone: str(b.phone, 30), email: str(b.email, 120),
    jp: ["jp0", "jp1", "jp2"].includes(b.jp) ? b.jp : "", lang: ["en", "zh", "ko", "vi", "ja"].includes(b.lang) ? b.lang : "",
    note: str(b.note, 1000), memo: str(b.memo, 1000), q: cleanQ(b.q)
  };
}

// ---- メール送信（追加インストール不要の簡易SMTP。ポート465のSSL接続に対応）----
const okAddr = s => typeof s === "string" && s.length <= 200 && /^[^\s<>"',;:\\]+@[^\s<>"',;:\\@]+\.[^\s<>"',;:\\@]+$/.test(s);
const b64 = s => Buffer.from(s, "utf8").toString("base64");
function encWord(s) { // 日本語などを含む件名・差出人名をメール用に変換
  s = String(s).replace(/[\r\n"<>]/g, " ").trim();
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const out = []; let cur = "";
  for (const ch of s) { if (Buffer.byteLength(cur + ch) > 39) { out.push(cur); cur = ""; } cur += ch; }
  if (cur) out.push(cur);
  return out.map(x => "=?UTF-8?B?" + b64(x) + "?=").join("\r\n ");
}
const mailConf = () => Object.assign({ host: "", port: 465, user: "", pass: "", from: "", fromName: "Koyama Internal Medicine Clinic" }, conf.smtp || {});
const mailReady = () => { const m = mailConf(); return !!(m.host && m.user && m.pass); };
const mailPublic = () => { const m = mailConf(); return { configured: mailReady(), host: m.host, port: m.port, user: m.user, from: m.from, fromName: m.fromName, hasPass: !!m.pass }; };
function smtpSend(to, subject, text) {
  const m = mailConf(), from = m.from || m.user, port = Number(m.port) || 465;
  const local = ["localhost", "127.0.0.1"].includes(m.host); // 動作テスト用
  return new Promise((resolve, reject) => {
    if (!okAddr(to) || !okAddr(from)) return reject(new Error("アドレスの形式が正しくありません"));
    if (port !== 465 && !local) return reject(new Error("ポートは465（SSL）を指定してください"));
    const sock = local ? net.connect({ host: m.host, port }) : tls.connect({ host: m.host, port, servername: m.host });
    let buf = "", cur = [], queue = [], waiter = null, done = false;
    const fail = e => { if (done) return; done = true; sock.destroy(); reject(e); };
    sock.setEncoding("utf8");
    sock.setTimeout(20000, () => fail(new Error("メールサーバーから応答がありません")));
    sock.on("error", e => fail(new Error("メールサーバーに接続できません（" + (e.code || e.message) + "）")));
    sock.on("close", () => fail(new Error("接続が切れました")));
    sock.on("data", d => {
      buf += d; let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 2); cur.push(l);
        if (/^\d{3} /.test(l)) { const r = cur.join(" "); cur = []; if (waiter) { const w = waiter; waiter = null; w(r); } else queue.push(r); }
      }
    });
    const read = () => new Promise(r => { if (queue.length) r(queue.shift()); else waiter = r; });
    const cmd = async (c, ok, label) => {
      if (c != null) sock.write(c + "\r\n");
      const r = await read();
      if (!ok.includes(r.slice(0, 3))) throw new Error((label || "送信エラー") + "：" + r.slice(0, 160));
      return r;
    };
    const body = b64(String(text).replace(/\r?\n/g, "\r\n")).replace(/.{76}/g, "$&\r\n");
    const msg = [
      "From: " + (m.fromName ? encWord(m.fromName) + " " : "") + "<" + from + ">",
      "To: <" + to + ">",
      "Subject: " + encWord(String(subject).slice(0, 200)),
      "Date: " + new Date().toUTCString().replace("GMT", "+0000"),
      "Message-ID: <" + crypto.randomBytes(12).toString("hex") + "@" + from.split("@")[1] + ">",
      "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", body
    ].join("\r\n");
    sock.once(local ? "connect" : "secureConnect", async () => {
      try {
        await cmd(null, ["220"]);
        await cmd("EHLO localhost", ["250"]);
        if (m.pass) {
          await cmd("AUTH LOGIN", ["334"], "ログイン方式が使えません");
          await cmd(b64(m.user), ["334"], "ユーザー名が受け付けられません");
          await cmd(b64(m.pass), ["235"], "ユーザー名かパスワードが違います");
        }
        await cmd("MAIL FROM:<" + from + ">", ["250"], "差出人が受け付けられません");
        await cmd("RCPT TO:<" + to + ">", ["250", "251"], "宛先が受け付けられません");
        await cmd("DATA", ["354"]);
        await cmd(msg + "\r\n.", ["250"]);
        done = true; sock.end("QUIT\r\n"); resolve();
      } catch (e) { fail(e); }
    });
  });
}

// ---- Googleカレンダー連携（オンライン診療の予定とMeetのURLを自動で作る）----
// 鍵（クライアントID・シークレット）は制作側があらかじめ config.json か環境変数に入れておく（「Google鍵の登録.command」）。
// 院は管理画面で「Googleと連携する」を押して許可するだけ。その許可（refresh token）を config.json に保存して使う
const G_TEST = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(process.env.GOOGLE_API_BASE || "") ? process.env.GOOGLE_API_BASE : ""; // 動作テスト用
const G_AUTH = G_TEST ? G_TEST + "/auth" : "https://accounts.google.com/o/oauth2/v2/auth";
const G_TOKEN = G_TEST ? G_TEST + "/token" : "https://oauth2.googleapis.com/token";
const G_CAL = (G_TEST || "https://www.googleapis.com") + "/calendar/v3";
const G_SCOPE = "https://www.googleapis.com/auth/calendar.events";
const gConf = () => { const g = Object.assign({ clientId: "", clientSecret: "", refreshToken: "" }, conf.google || {});
  if (!g.clientId && process.env.GOOGLE_CLIENT_ID) { g.clientId = process.env.GOOGLE_CLIENT_ID; g.clientSecret = process.env.GOOGLE_CLIENT_SECRET || ""; }
  return g; };
const gReady = () => { const g = gConf(); return !!(g.clientId && g.clientSecret && g.refreshToken); };
const siteUrl = req => {
  if (conf.siteUrl) return String(conf.siteUrl).replace(/\/+$/, "");
  const h = req.headers.host || ("localhost:" + PORT);
  return (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(h) ? "http://" : "https://") + h;
};
const gPublic = req => { const g = gConf(); return { hasClient: !!(g.clientId && g.clientSecret), connected: gReady(), redirectUri: siteUrl(req) + "/api/google/callback" }; };
let gTok = { v: "", exp: 0 };
const gStates = new Map(); // 連携の途中であることを確かめる合言葉 -> { 期限, 戻り先 }
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function gAccess() {
  if (gTok.v && gTok.exp > Date.now() + 60000) return gTok.v;
  const g = gConf();
  const r = await fetch(G_TOKEN, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: g.clientId, client_secret: g.clientSecret, refresh_token: g.refreshToken, grant_type: "refresh_token" }), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(j.error === "invalid_grant" ? "Googleとの連携が切れています。設定から連携し直してください" : "Googleの認証に失敗しました（" + (j.error || r.status) + "）");
  gTok = { v: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return gTok.v;
}
async function gApi(method, pathq, data) {
  const r = await fetch(G_CAL + pathq, { method, headers: Object.assign({ Authorization: "Bearer " + await gAccess() }, data ? { "Content-Type": "application/json" } : {}),
    body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(20000) });
  if (r.status === 204) return {};
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error("Googleカレンダーのエラー（" + ((j.error && j.error.message) || r.status) + "）"); e.status = r.status; throw e; }
  return j;
}
const gTimes = r => { // 予定は30分（日本時間）
  const [h, mi] = r.time.split(":").map(Number), e = h * 60 + mi + 30;
  return { start: { dateTime: r.date + "T" + r.time + ":00+09:00", timeZone: "Asia/Tokyo" }, end: { dateTime: r.date + "T" + pad(Math.floor(e / 60)) + ":" + pad(e % 60) + ":00+09:00", timeZone: "Asia/Tokyo" } };
};
const meetOf = ev => ev.hangoutLink || (((ev.conferenceData || {}).entryPoints || []).find(x => x.entryPointType === "video") || {}).uri || "";
const evPath = id => "/calendars/primary/events/" + encodeURIComponent(id);
async function gCreate(r) {
  const LJ = { en: "英語", zh: "中国語", ko: "韓国語", vi: "ベトナム語", ja: "日本語" };
  const data = Object.assign({
    summary: "オンライン診療　" + r.name + "（" + r.ref + "）",
    description: ["予約番号：" + r.ref, "区分：" + (r.visit === "follow" ? "再診" : "初診"), r.phone && "電話：" + r.phone, r.email && "メール：" + r.email, LJ[r.lang] && "言語：" + LJ[r.lang]].filter(Boolean).concat("", "予約サイトから自動で登録された予定です。").join("\n"),
    conferenceData: { createRequest: { requestId: r.id + "-" + Date.now().toString(36), conferenceSolutionKey: { type: "hangoutsMeet" } } }
  }, gTimes(r));
  let ev = await gApi("POST", "/calendars/primary/events?conferenceDataVersion=1", data), url = meetOf(ev);
  for (let i = 0; i < 3 && !url && ev.id; i++) { await sleep(800); ev = await gApi("GET", evPath(ev.id)); url = meetOf(ev); } // Meetの発行が少し遅れることがある
  if (!url) { if (ev.id) await gApi("DELETE", evPath(ev.id)).catch(() => {}); throw new Error("MeetのURLを発行できませんでした"); }
  return { url, eventId: ev.id, htmlLink: ev.htmlLink || "", createdAt: new Date().toISOString() };
}
async function gRemove(meet) { // 予定を消す（すでに無い場合は成功扱い）
  if (!meet || !meet.eventId || !gReady()) return;
  try { await gApi("DELETE", evPath(meet.eventId)); } catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }
}
function patchRec(id, fn) { // 最新の一覧を読み直してから1件だけ書き換える
  const list = getBookings(), r = list.find(x => x.id === id);
  if (r) { fn(r); writeJson(F_BOOK, list); }
  return r;
}
// オンライン診療の予約に、まだ無ければ予定とMeetを作る。結果（URLまたはエラー）を予約に記録する
async function ensureMeet(rec) {
  if (rec.place !== "online" || rec.status === "cancelled" || (rec.meet && rec.meet.url) || !gReady()) return rec;
  let meet = null, err = "";
  try { meet = await gCreate(rec); } catch (e) { err = e.message; }
  return patchRec(rec.id, r => { if (meet) { r.meet = meet; delete r.meetError; } else r.meetError = err; }) || rec;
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
  if (p === "/api/google/callback" && m === "GET") { // Googleの許可画面から戻ってくる場所
    const q = new URL(req.url, "http://x").searchParams, st = gStates.get(q.get("state") || "");
    gStates.delete(q.get("state") || "");
    const back = ok => { res.writeHead(302, { Location: "/admin.html?google=" + ok, "Cache-Control": "no-store" }); res.end(); };
    if (!st || st.exp < Date.now() || !q.get("code")) return back("ng");
    try {
      const g = gConf();
      const r = await fetch(G_TOKEN, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code: q.get("code"), client_id: g.clientId, client_secret: g.clientSecret, redirect_uri: st.redirect, grant_type: "authorization_code" }), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.refresh_token) return back("ng");
      conf.google = Object.assign({}, conf.google, { refreshToken: j.refresh_token }); writeJson(F_CONF, conf);
      gTok = j.access_token ? { v: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 } : { v: "", exp: 0 };
      return back("ok");
    } catch (e) { return back("ng"); }
  }
  if (p === "/api/ping") return send(res, 200, { ok: true });

  if (p === "/api/availability" && m === "GET") {
    const s = getSettings();
    return send(res, 200, { closed: s.closed, full: fullMap(getBookings(), s.capacity) });
  }

  if (p === "/api/bookings" && m === "POST") { // 患者さんからの予約
    const b = await body(req), s = getSettings(), who = "book:" + ipOf(req);
    if (recent(who, 60 * 60 * 1000) >= 8) return send(res, 429, { error: "busy" }); // 同じ接続元からは1時間に8件まで
    if (!str(b.name, 80) || !str(b.phone, 30) || !/^\S+@\S+\.\S+$/.test(str(b.email, 120)) || !isDate(b.date) || !isTime(b.time) || !isDate(b.dob)) return send(res, 400, { error: "invalid" });
    if (!qComplete(cleanQ(b.q))) return send(res, 400, { error: "invalid" });
    const age = (Date.now() - new Date(b.dob + "T00:00:00")) / (365.2425 * 864e5);
    if (age < 20) return send(res, 400, { error: "age" });
    if (b.date < dayStr(3) || s.closed.includes(b.date) || !slotsFor(b.date).includes(b.time)) return send(res, 409, { error: "full" });
    const list = getBookings();
    if ((fullMap(list, s.capacity)[b.date] || []).includes(b.time)) return send(res, 409, { error: "full" });
    let rec = newRecord(b, "web");
    list.push(rec); writeJson(F_BOOK, list); hit(who);
    rec = await ensureMeet(rec); // オンライン診療ならGoogleカレンダーに予定とMeetを作る（失敗しても予約は受け付ける）
    return send(res, 200, { booking: { ref: rec.ref, date: rec.date, time: rec.time, place: rec.place, meetUrl: (rec.meet && rec.meet.url) || "" } });
  }

  if (p === "/api/login" && m === "POST") {
    const b = await body(req), who = "login:" + ipOf(req);
    if (recent(who, 15 * 60 * 1000) >= 10) return send(res, 429, { error: "wait" }); // 10回まちがえたら15分待つ
    const a = Buffer.from(String(b.password || "")), c = Buffer.from(conf.adminPassword);
    if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) { hit(who); return send(res, 401, { error: "password" }); }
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
      const list = getBookings(); let rec = newRecord(b, "staff");
      list.push(rec); writeJson(F_BOOK, list);
      rec = await ensureMeet(rec);
      return send(res, 200, { booking: rec });
    }
    if (p === "/api/admin/gconfig" && m === "GET") return send(res, 200, gPublic(req));
    if (p === "/api/admin/gauth" && m === "POST") { // Googleの許可画面のURLを作る
      const g = gConf(); if (!g.clientId || !g.clientSecret) return send(res, 400, { error: "noconfig" });
      const state = crypto.randomBytes(16).toString("hex"), redirect = siteUrl(req) + "/api/google/callback";
      for (const [k, v] of gStates) if (v.exp < Date.now()) gStates.delete(k);
      gStates.set(state, { exp: Date.now() + 10 * 60 * 1000, redirect });
      return send(res, 200, { url: G_AUTH + "?" + new URLSearchParams({ client_id: g.clientId, redirect_uri: redirect, response_type: "code", scope: G_SCOPE, access_type: "offline", prompt: "consent", state }) });
    }
    if (p === "/api/admin/gdisconnect" && m === "POST") {
      conf.google = Object.assign({}, conf.google, { refreshToken: "" }); writeJson(F_CONF, conf); gTok = { v: "", exp: 0 };
      return send(res, 200, gPublic(req));
    }
    if (p === "/api/admin/gtest" && m === "POST") {
      if (!gReady()) return send(res, 400, { error: "noconfig" });
      try { await gApi("GET", "/calendars/primary/events?maxResults=1"); } catch (e) { return send(res, 502, { error: "google", detail: e.message }); }
      return send(res, 200, { ok: true });
    }
    const mg = p.match(/^\/api\/admin\/bookings\/([0-9a-f]+)\/meet$/);
    if (mg && m === "POST") { // Meetを作り直す（予約時に作れなかった場合など）
      const r0 = getBookings().find(x => x.id === mg[1]);
      if (!r0) return send(res, 404, { error: "notfound" });
      if (!gReady()) return send(res, 400, { error: "noconfig" });
      if (r0.place !== "online" || r0.status === "cancelled") return send(res, 400, { error: "invalid" });
      const r = await ensureMeet(r0);
      if (!(r.meet && r.meet.url)) return send(res, 502, { error: "google", detail: r.meetError || "" });
      return send(res, 200, { booking: r });
    }
    if (p === "/api/admin/mailconfig" && m === "GET") return send(res, 200, mailPublic());
    if (p === "/api/admin/mailconfig" && m === "PUT") {
      const b = await body(req), old = mailConf();
      const nx = { host: str(b.host, 120), port: parseInt(b.port, 10) || 465, user: str(b.user, 200), pass: b.pass ? String(b.pass).slice(0, 200) : old.pass, from: str(b.from, 200), fromName: str(b.fromName, 80) };
      if (nx.from && !okAddr(nx.from)) return send(res, 400, { error: "invalid" });
      conf.smtp = nx; writeJson(F_CONF, conf);
      return send(res, 200, mailPublic());
    }
    if (p === "/api/admin/mailtest" && m === "POST") {
      const b = await body(req);
      if (!mailReady() && !["localhost", "127.0.0.1"].includes(mailConf().host)) return send(res, 400, { error: "noconfig" });
      try { await smtpSend(str(b.to, 200), "テスト送信（こやま内科クリニック 予約管理）", "このメールは予約管理画面からのテスト送信です。\nThis is a test message from the booking admin."); }
      catch (e) { return send(res, 502, { error: "mail", detail: e.message }); }
      return send(res, 200, { ok: true });
    }
    const mx = p.match(/^\/api\/admin\/bookings\/([0-9a-f]+)\/mail$/);
    if (mx && m === "POST") { // 予約確定メールを送る
      const b = await body(req), list = getBookings(), r = list.find(x => x.id === mx[1]);
      if (!r) return send(res, 404, { error: "notfound" });
      if (!mailReady() && !["localhost", "127.0.0.1"].includes(mailConf().host)) return send(res, 400, { error: "noconfig" });
      const subject = str(b.subject, 200), text = String(b.text || "").slice(0, 10000);
      if (!subject || !text.trim()) return send(res, 400, { error: "invalid" });
      try { await smtpSend(str(b.to, 200), subject, text); }
      catch (e) { return send(res, 502, { error: "mail", detail: e.message }); }
      r.mailedAt = new Date().toISOString(); if (r.status === "new") r.status = "confirmed"; r.updatedAt = r.mailedAt;
      writeJson(F_BOOK, list);
      return send(res, 200, { booking: r });
    }
    const mm = p.match(/^\/api\/admin\/bookings\/([0-9a-f]+)$/);
    if (mm) {
      const list = getBookings(), i = list.findIndex(x => x.id === mm[1]);
      if (i < 0) return send(res, 404, { error: "notfound" });
      if (m === "PATCH") {
        const b = await body(req), r = list[i], was = r.date + " " + r.time;
        if (["new", "confirmed", "done", "cancelled"].includes(b.status)) r.status = b.status;
        if (isDate(b.date)) r.date = b.date;
        if (isTime(b.time)) r.time = b.time;
        if (b.memo != null) r.memo = str(b.memo, 1000);
        if (b.mailed === true) r.mailedAt = new Date().toISOString();
        r.updatedAt = new Date().toISOString();
        writeJson(F_BOOK, list);
        // Googleカレンダーの予定も合わせる：キャンセルなら消す、日時が変わったら動かす
        let out = r;
        if (r.meet && r.meet.eventId && gReady()) {
          if (r.status === "cancelled") {
            let err = ""; try { await gRemove(r.meet); } catch (e) { err = e.message; }
            out = patchRec(r.id, x => { if (err) x.meetError = err; else { delete x.meet; delete x.meetError; } }) || r;
          } else if (was !== r.date + " " + r.time) {
            let err = ""; try { await gApi("PATCH", evPath(r.meet.eventId), gTimes(r)); } catch (e) { err = e.message; }
            out = patchRec(r.id, x => { if (err) x.meetError = "予定の日時を変更できませんでした。" + err; else delete x.meetError; }) || r;
          }
        }
        return send(res, 200, { booking: out });
      }
      if (m === "DELETE") {
        const gone = list[i]; list.splice(i, 1); writeJson(F_BOOK, list);
        await gRemove(gone.meet).catch(() => {});
        return send(res, 200, { ok: true });
      }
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
  if (rel.startsWith("..") || path.isAbsolute(rel) || /^(data|\.git|\.claude)(\/|$)/.test(rel) || /^\./.test(path.basename(rel)) || ["config.json", "server.js", "set-google-key.js"].includes(rel) || !MIME[path.extname(file)]) { res.writeHead(404); return res.end("Not found"); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)], "Cache-Control": "no-cache" });
    res.end(buf);
  });
}).listen(PORT, HOST, () => {
  if (PROXY) return console.log("こやま内科クリニック 予約サイト 起動（ポート " + PORT + "）"); // サーバーの記録にパスワードを残さない
  console.log("\n  こやま内科クリニック 予約サイト 起動中");
  console.log("  予約サイト : http://localhost:" + PORT + "/");
  console.log("  管理画面   : http://localhost:" + PORT + "/admin.html");
  console.log("  管理パスワード : " + conf.adminPassword + "   （変更は config.json を書き換え）");
  console.log("  終了するにはこのウィンドウを閉じてください\n");
});
