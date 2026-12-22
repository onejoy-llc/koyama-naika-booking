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
const qComplete = q => !!(q && q.address && q.height && q.weight && q.cond && q.med && q.allergy && q.glp1);
// ---- Square オンライン決済（ゼップバウンドの事前決済）----
const PRICE = { "2.5": 4720, "5": 7460, "7.5": 9350, "10": 10600, "12.5": 11900, "15": 12900 }; // 1本あたり（円）
const HOLD_MS = 30 * 60 * 1000; // 支払い待ちのまま枠を押さえておく時間
function cleanMed(b) { // 初診は2.5mg固定、再診は選んだ用量。金額はサーバー側で計算する
  const m = b.med || {}, dose = b.visit === "follow" ? String(m.dose) : "2.5", qty = parseInt(m.qty, 10);
  if (!Object.prototype.hasOwnProperty.call(PRICE, dose) || !(qty >= 1 && qty <= 4)) return null;
  return { dose, qty, amount: PRICE[dose] * qty };
}
const sqConf = () => Object.assign({ env: "sandbox", accessToken: "", locationId: "", locationName: "", currency: "JPY" }, conf.square || {});
const payReady = () => { const c = sqConf(); return !!(c.accessToken && c.locationId); };
const payPublic = () => { const c = sqConf(); return { configured: payReady(), env: c.env, locationId: c.locationId, locationName: c.locationName, currency: c.currency, hasToken: !!c.accessToken }; };
// 動作確認用：このパソコン内の模擬サーバーにだけ向け先を変えられる
const SQ_TEST = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(process.env.SQUARE_API_BASE || "") ? process.env.SQUARE_API_BASE : "";
async function sq(method, p, data) {
  const c = sqConf(), base = SQ_TEST || (c.env === "production" ? "https://connect.squareup.com" : "https://connect.squareupsandbox.com");
  let r, j = {};
  try {
    r = await fetch(base + p, { method, headers: { Authorization: "Bearer " + c.accessToken, "Square-Version": "2026-12-16", "Content-Type": "application/json" }, body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(20000) });
    j = await r.json().catch(() => ({}));
  } catch (e) { throw new Error("Squareに接続できません"); }
  if (!r.ok) { const er = (j.errors && j.errors[0]) || {}; throw new Error((er.code || "HTTP " + r.status) + (er.detail ? "：" + er.detail : "")); }
  return j;
}
function siteUrl(req) { // 決済後に戻ってくる先
  if (conf.siteUrl) return String(conf.siteUrl).replace(/\/+$/, "");
  const host = req.headers.host || "localhost:" + PORT, local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  return (req.headers["x-forwarded-proto"] === "https" || !local ? "https" : "http") + "://" + host;
}
function patchRec(id, fn) {
  const list = getBookings(), r = list.find(x => x.id === id);
  if (!r) return null;
  fn(r); r.updatedAt = new Date().toISOString(); writeJson(F_BOOK, list);
  return r;
}
async function checkPaid(rec) { // Squareに問い合わせて、本当に支払い済みかを確かめる（支払い済みなら決済IDを返す）
  const o = (await sq("GET", "/v2/orders/" + encodeURIComponent(rec.pay.orderId))).order || {};
  for (const t of o.tenders || []) {
    const pay = (await sq("GET", "/v2/payments/" + encodeURIComponent(t.payment_id || t.id))).payment || {};
    if (pay.status === "COMPLETED" && pay.amount_money && Number(pay.amount_money.amount) >= rec.pay.amount) return pay.id;
  }
  return "";
}
const markPaid = (id, paymentId) => patchRec(id, r => {
  r.pay.status = "paid"; r.pay.paymentId = paymentId; r.pay.paidAt = new Date().toISOString();
  if (r.status === "pending" || r.pay.expired) r.status = "new";
});
let sweeping = false;
async function sweep() { // 支払い待ちの予約を見回る：支払われていれば受付に、30分たっても未払いなら取り消して枠を空ける
  if (sweeping || !payReady()) return; sweeping = true;
  try {
    for (const r of getBookings().filter(x => x.status === "pending" && x.pay && x.pay.status === "pending")) {
      let pid = ""; try { pid = await checkPaid(r); } catch (e) { continue; }
      if (pid) { markPaid(r.id, pid); continue; }
      if (Date.now() - new Date(r.createdAt) < HOLD_MS) continue;
      try { await sq("DELETE", "/v2/online-checkout/payment-links/" + encodeURIComponent(r.pay.linkId)); } catch (e) {}
      try { pid = await checkPaid(r); } catch (e) {} // 取り消しとほぼ同時に支払われた場合に備えて、もう一度確かめる
      if (pid) { markPaid(r.id, pid); continue; }
      patchRec(r.id, x => { x.status = "cancelled"; x.pay.status = "expired"; x.pay.expired = true; });
    }
  } finally { sweeping = false; }
}
setInterval(() => sweep().catch(() => {}), 60000);

function newRecord(b, source) {
  return {
    id: crypto.randomBytes(8).toString("hex"),
    ref: "K" + crypto.randomInt(100000, 1000000),
    createdAt: new Date().toISOString(), status: source === "web" ? "new" : "confirmed", source,
    place: b.place === "online" ? "online" : "clinic", visit: b.visit === "follow" ? "follow" : "first",
    date: b.date, time: b.time,
    name: str(b.name, 80), dob: isDate(b.dob) ? b.dob : "", phone: str(b.phone, 30), email: str(b.email, 120),
    jp: ["jp0", "jp1", "jp2"].includes(b.jp) ? b.jp : "", lang: ["en", "zh", "ko", "vi", "ja"].includes(b.lang) ? b.lang : "",
    note: str(b.note, 1000), memo: str(b.memo, 1000), q: cleanQ(b.q), med: cleanMed(b)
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
  if (p === "/api/ping") return send(res, 200, { ok: true, pay: payReady() });

  if (p === "/api/availability" && m === "GET") {
    const s = getSettings();
    return send(res, 200, { closed: s.closed, full: fullMap(getBookings(), s.capacity) });
  }

  if (p === "/api/bookings" && m === "POST") { // 患者さんからの予約
    const b = await body(req), s = getSettings();
    if (!str(b.name, 80) || !str(b.phone, 30) || !/^\S+@\S+\.\S+$/.test(str(b.email, 120)) || !isDate(b.date) || !isTime(b.time) || !isDate(b.dob)) return send(res, 400, { error: "invalid" });
    if (!qComplete(cleanQ(b.q))) return send(res, 400, { error: "invalid" });
    const age = (Date.now() - new Date(b.dob + "T00:00:00")) / (365.2425 * 864e5);
    if (age < 20) return send(res, 400, { error: "age" });
    if (b.date <= todayStr() || s.closed.includes(b.date) || !slotsFor(b.date).includes(b.time)) return send(res, 409, { error: "full" });
    const list = getBookings();
    if ((fullMap(list, s.capacity)[b.date] || []).includes(b.time)) return send(res, 409, { error: "full" });
    const rec = newRecord(b, "web");
    if (!rec.med) return send(res, 400, { error: "invalid" });
    if (!payReady()) { // Square未設定の間は、これまでどおり決済なしで受け付ける
      rec.pay = { status: "none", amount: rec.med.amount };
      list.push(rec); writeJson(F_BOOK, list);
      return send(res, 200, { booking: { ref: rec.ref, date: rec.date, time: rec.time } });
    }
    // 予約を「支払い待ち」で仮登録し、Squareの決済ページを作る
    const c = sqConf(), token = crypto.randomBytes(16).toString("hex");
    let link;
    try {
      link = (await sq("POST", "/v2/online-checkout/payment-links", {
        idempotency_key: rec.id,
        quick_pay: { name: "Zepbound " + rec.med.dose + "mg x " + rec.med.qty + " (" + rec.ref + ")", price_money: { amount: rec.med.amount, currency: c.currency }, location_id: c.locationId },
        checkout_options: { redirect_url: siteUrl(req) + "/?paid=" + token },
        pre_populated_data: { buyer_email: rec.email },
        payment_note: "Booking " + rec.ref + " / " + rec.date + " " + rec.time
      })).payment_link;
      if (!link || !link.order_id || !(link.url || link.long_url)) throw new Error("決済ページを作れませんでした");
    } catch (e) { console.error("  Square: " + e.message); return send(res, 502, { error: "pay" }); }
    rec.status = "pending";
    rec.pay = { status: "pending", amount: rec.med.amount, currency: c.currency, env: c.env, token, linkId: link.id, orderId: link.order_id, url: link.url || link.long_url };
    const now = getBookings(); // 決済ページを作っている間に同じ枠が埋まっていないか、もう一度確かめる
    if ((fullMap(now, s.capacity)[b.date] || []).includes(b.time)) {
      sq("DELETE", "/v2/online-checkout/payment-links/" + encodeURIComponent(link.id)).catch(() => {});
      return send(res, 409, { error: "full" });
    }
    now.push(rec); writeJson(F_BOOK, now);
    return send(res, 200, { booking: { ref: rec.ref, date: rec.date, time: rec.time }, payUrl: rec.pay.url });
  }

  if (p === "/api/bookings/confirm" && m === "POST") { // 決済ページから戻ってきたとき：支払いを確かめて予約を受け付ける
    const b = await body(req), tk = str(b.token, 64);
    let r = /^[0-9a-f]{32}$/.test(tk) ? getBookings().find(x => x.pay && x.pay.token === tk) : null;
    if (!r) return send(res, 404, { error: "notfound" });
    if (r.pay.status === "pending" || r.pay.status === "expired") {
      let pid = ""; try { pid = await checkPaid(r); } catch (e) { if (r.pay.status === "pending") return send(res, 502, { error: "pay" }); }
      if (pid) r = markPaid(r.id, pid);
    }
    if (r.pay.status === "paid") return send(res, 200, { state: "paid", booking: { ref: r.ref, date: r.date, time: r.time, place: r.place, visit: r.visit, name: r.name, med: r.med, amount: r.pay.amount } });
    if (r.pay.status === "pending") return send(res, 200, { state: "unpaid", payUrl: r.pay.url });
    return send(res, 200, { state: "expired" });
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
    if (p === "/api/admin/payconfig" && m === "GET") return send(res, 200, payPublic());
    if (p === "/api/admin/payconfig" && m === "PUT") {
      const b = await body(req), old = sqConf(), tok = b.accessToken ? String(b.accessToken).trim().slice(0, 300) : old.accessToken, loc = str(b.locationId, 80);
      const same = tok === old.accessToken && loc === old.locationId && (b.env === "production") === (old.env === "production");
      conf.square = { env: b.env === "production" ? "production" : "sandbox", accessToken: tok, locationId: loc, locationName: same ? old.locationName : "", currency: same ? old.currency : "JPY" };
      writeJson(F_CONF, conf);
      return send(res, 200, payPublic());
    }
    if (p === "/api/admin/paytest" && m === "POST") { // 接続テスト：店舗（ロケーション）を確かめ、未入力なら自動で選ぶ
      const c = sqConf();
      if (!c.accessToken) return send(res, 400, { error: "noconfig" });
      let loc;
      try {
        if (c.locationId) loc = (await sq("GET", "/v2/locations/" + encodeURIComponent(c.locationId))).location;
        else loc = ((await sq("GET", "/v2/locations")).locations || []).find(x => x.status === "ACTIVE");
        if (!loc) throw new Error("利用できる店舗（ロケーション）が見つかりません");
      } catch (e) { return send(res, 502, { error: "pay", detail: e.message }); }
      conf.square = Object.assign(c, { locationId: loc.id, locationName: loc.name || "", currency: loc.currency || "JPY" });
      writeJson(F_CONF, conf);
      return send(res, 200, payPublic());
    }
    const mr = p.match(/^\/api\/admin\/bookings\/([0-9a-f]+)\/refund$/);
    if (mr && m === "POST") { // 事前決済分を全額返金し、予約をキャンセルにする
      const r = getBookings().find(x => x.id === mr[1]);
      if (!r) return send(res, 404, { error: "notfound" });
      if (!r.pay || r.pay.status !== "paid" || !r.pay.paymentId) return send(res, 400, { error: "invalid" });
      let rf;
      try {
        rf = (await sq("POST", "/v2/refunds", { idempotency_key: "rf-" + r.id, payment_id: r.pay.paymentId, amount_money: { amount: r.pay.amount, currency: r.pay.currency || "JPY" }, reason: "Booking cancelled " + r.ref })).refund || {};
        if (["REJECTED", "FAILED"].includes(rf.status)) throw new Error("返金が受け付けられませんでした（" + rf.status + "）");
      } catch (e) { return send(res, 502, { error: "pay", detail: e.message }); }
      const nr = patchRec(r.id, x => { x.pay.status = "refunded"; x.pay.refundId = rf.id || ""; x.pay.refundedAt = new Date().toISOString(); x.status = "cancelled"; });
      return send(res, 200, { booking: nr });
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
        const b = await body(req), r = list[i];
        if (["new", "confirmed", "done", "cancelled"].includes(b.status)) r.status = b.status;
        if (isDate(b.date)) r.date = b.date;
        if (isTime(b.time)) r.time = b.time;
        if (b.memo != null) r.memo = str(b.memo, 1000);
        if (b.mailed === true) r.mailedAt = new Date().toISOString();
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
