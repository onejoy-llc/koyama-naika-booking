// こやま内科クリニック 予約サイト ― Cloudflare Workers 用のサーバー処理
// ・画面（index.html / admin.html / 画像）は Cloudflare が配信し、/api/ だけがここに来る
// ・予約データと設定は Supabase（kc_bookings / kc_kv / kc_hits / kc_backup）に保存する
// ・パソコン上の試し起動は従来どおり server.js（node server.js）。処理の内容は同じ
import { connect } from "cloudflare:sockets";

const enc = new TextEncoder();
const pad = n => String(n).padStart(2, "0");
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const rnd = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async s => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}
const same = async (a, b) => (await sha("a:" + a)) === (await sha("a:" + b)); // 長さや一致位置が外から分からない比べ方
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isLocal = u => /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(u || "");

const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + "T00:00:00Z"));
const isTime = s => /^\d{2}:\d{2}$/.test(s);
function slotsFor(dateStr) { // 診療時間（最終受付は終了15分前）
  const w = new Date(dateStr + "T00:00:00Z").getUTCDay();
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
// 日本時間での「n日後」の日付（Cloudflare の時計は世界標準時なので9時間足して数える）
const dayStr = n => { const d = new Date(Date.now() + 9 * 3600e3 + n * 864e5); return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate()); };
const str = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
const yn = v => (v === "yes" || v === "no" ? v : "");
function cleanQ(q) { // 問診票（予約サイトで患者さんが入力）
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
    id: rnd(8),
    ref: "K" + (100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000)),
    createdAt: new Date().toISOString(), status: source === "web" ? "new" : "confirmed", source,
    place: b.place === "online" ? "online" : "clinic", visit: b.visit === "follow" ? "follow" : "first",
    date: b.date, time: b.time,
    name: str(b.name, 80), dob: isDate(b.dob) ? b.dob : "", phone: str(b.phone, 30), email: str(b.email, 120),
    jp: ["jp0", "jp1", "jp2"].includes(b.jp) ? b.jp : "", lang: ["en", "zh", "ko", "vi", "ja"].includes(b.lang) ? b.lang : "",
    note: str(b.note, 1000), memo: str(b.memo, 1000), q: cleanQ(b.q)
  };
}

// ---- Supabase（保存先）----
function makeDb(env) {
  const base = String(env.SUPABASE_URL || "").replace(/\/+$/, "") + "/rest/v1/";
  const call = async (method, path, data, prefer) => {
    const r = await fetch(base + path, {
      method, signal: AbortSignal.timeout(15000),
      headers: Object.assign({ apikey: env.SUPABASE_KEY, Authorization: "Bearer " + env.SUPABASE_KEY, "x-app-key": env.DB_KEY || "", "Content-Type": "application/json" }, prefer ? { Prefer: prefer } : {}),
      body: data == null ? undefined : JSON.stringify(data)
    });
    if (!r.ok) throw new Error("保存先のエラー（" + r.status + "）" + (await r.text()).slice(0, 200));
    const t = await r.text();
    return t ? JSON.parse(t) : null;
  };
  const row = r => ({ id: r.id, date: r.date, time: r.time, status: r.status, data: r });
  const db = {
    async all() { // 予約をすべて（1000件ずつ読む）
      const out = [];
      for (let off = 0; ; off += 1000) {
        const a = await call("GET", "kc_bookings?select=data&order=created_at.asc,id.asc&limit=1000&offset=" + off);
        for (const x of a) out.push(x.data);
        if (a.length < 1000) return out;
      }
    },
    slots: from => call("GET", "kc_bookings?select=date,time,status&status=neq.cancelled&date=gte." + from + "&limit=5000"),
    async one(id) { const a = await call("GET", "kc_bookings?select=data&id=eq." + encodeURIComponent(id)); return a[0] ? a[0].data : null; },
    book: (rec, cap) => call("POST", "rpc/kc_book", { rec, cap }),
    put: rec => call("POST", "kc_bookings", row(rec), "resolution=merge-duplicates,return=minimal"),
    save: rec => call("PATCH", "kc_bookings?id=eq." + encodeURIComponent(rec.id), { date: rec.date, time: rec.time, status: rec.status, data: rec }, "return=minimal"),
    del: id => call("DELETE", "kc_bookings?id=eq." + encodeURIComponent(id), null, "return=minimal"),
    async get(key, def) { const a = await call("GET", "kc_kv?select=value&key=eq." + key); return a[0] ? a[0].value : def; },
    set: (key, value) => call("POST", "kc_kv", { key, value, updated_at: new Date().toISOString() }, "resolution=merge-duplicates,return=minimal"),
    async recent(key, ms) { // 直近の回数
      const a = await call("GET", "kc_hits?select=id&key=eq." + encodeURIComponent(key) + "&at=gte." + encodeURIComponent(new Date(Date.now() - ms).toISOString()) + "&limit=50");
      return a.length;
    },
    hit: key => call("POST", "kc_hits", { key }, "return=minimal"),
    snapshot: () => call("POST", "rpc/kc_snapshot", {})
  };
  return db;
}
const getSettings = async db => Object.assign({ closed: [], capacity: 1 }, await db.get("settings", {}));

// ---- メール送信（ポート465のSSL接続）----
const okAddr = s => typeof s === "string" && s.length <= 200 && /^[^\s<>"',;:\\]+@[^\s<>"',;:\\@]+\.[^\s<>"',;:\\@]+$/.test(s);
const b64 = s => { const u = enc.encode(s); let t = ""; for (let i = 0; i < u.length; i += 0x8000) t += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(t); };
function encWord(s) { // 日本語などを含む件名・差出人名をメール用に変換
  s = String(s).replace(/[\r\n"<>]/g, " ").trim();
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const out = []; let cur = "";
  for (const ch of s) { if (enc.encode(cur + ch).length > 39) { out.push(cur); cur = ""; } cur += ch; }
  if (cur) out.push(cur);
  return out.map(x => "=?UTF-8?B?" + b64(x) + "?=").join("\r\n ");
}
const mailConf = async db => Object.assign({ host: "", port: 465, user: "", pass: "", from: "", fromName: "Koyama Internal Medicine Clinic" }, await db.get("smtp", {}));
const mailOk = m => !!(m.host && m.user && m.pass) || ["localhost", "127.0.0.1"].includes(m.host);
const mailPublic = m => ({ configured: !!(m.host && m.user && m.pass), host: m.host, port: m.port, user: m.user, from: m.from, fromName: m.fromName, hasPass: !!m.pass });
async function smtpSend(m, to, subject, text) {
  const from = m.from || m.user, port = Number(m.port) || 465;
  const local = ["localhost", "127.0.0.1"].includes(m.host); // 動作テスト用
  if (!okAddr(to) || !okAddr(from)) throw new Error("アドレスの形式が正しくありません");
  if (port !== 465 && !local) throw new Error("ポートは465（SSL）を指定してください");
  let sock;
  try { sock = connect({ hostname: m.host, port }, { secureTransport: local ? "off" : "on", allowHalfOpen: false }); await sock.opened; }
  catch (e) { throw new Error("メールサーバーに接続できません（" + String(e.message || e).slice(0, 80) + "）"); }
  const reader = sock.readable.getReader(), writer = sock.writable.getWriter(), dec = new TextDecoder();
  let buf = "", cur = [];
  const read = async () => { // 応答を1つ読む（複数行の応答は最後の行まで）
    for (;;) {
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 2); cur.push(l);
        if (/^\d{3} /.test(l)) { const r = cur.join(" "); cur = []; return r; }
      }
      const x = await Promise.race([reader.read(), sleep(20000).then(() => ({ timeout: true }))]);
      if (x.timeout) throw new Error("メールサーバーから応答がありません");
      if (x.done) throw new Error("接続が切れました");
      buf += dec.decode(x.value, { stream: true });
    }
  };
  const cmd = async (c, ok, label) => {
    if (c != null) await writer.write(enc.encode(c + "\r\n"));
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
    "Message-ID: <" + rnd(12) + "@" + from.split("@")[1] + ">",
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", body
  ].join("\r\n");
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
    await writer.write(enc.encode("QUIT\r\n")).catch(() => {});
  } finally { try { await sock.close(); } catch (e) {} }
}

// ---- Googleカレンダー連携（オンライン診療の予定とMeetのURLを自動で作る）----
// 鍵（クライアントID・シークレット）は制作側が Cloudflare の「シークレット」に入れておく。
// 院は管理画面で「Googleと連携する」を押して許可するだけ。その許可（refresh token）は Supabase に保存する
const G_SCOPE = "https://www.googleapis.com/auth/calendar.events";
let gTok = { v: "", exp: 0, rt: "" };
function makeG(env, db) {
  const T = isLocal(env.GOOGLE_API_BASE) ? env.GOOGLE_API_BASE : ""; // 動作テスト用
  const AUTH = T ? T + "/auth" : "https://accounts.google.com/o/oauth2/v2/auth";
  const TOKEN = T ? T + "/token" : "https://oauth2.googleapis.com/token";
  const CAL = (T || "https://www.googleapis.com") + "/calendar/v3";
  const id = env.GOOGLE_CLIENT_ID || "", secret = env.GOOGLE_CLIENT_SECRET || "";
  let rt = null;
  const evPath = i => "/calendars/primary/events/" + encodeURIComponent(i);
  const meetOf = ev => ev.hangoutLink || (((ev.conferenceData || {}).entryPoints || []).find(x => x.entryPointType === "video") || {}).uri || "";
  const times = r => { // 予定は30分（日本時間）
    const [h, mi] = r.time.split(":").map(Number), e = h * 60 + mi + 30;
    return { start: { dateTime: r.date + "T" + r.time + ":00+09:00", timeZone: "Asia/Tokyo" }, end: { dateTime: r.date + "T" + pad(Math.floor(e / 60)) + ":" + pad(e % 60) + ":00+09:00", timeZone: "Asia/Tokyo" } };
  };
  const g = {
    hasClient: !!(id && secret),
    async refresh() { if (rt === null) rt = ((await db.get("google", {})) || {}).refreshToken || ""; return rt; },
    async ready() { return g.hasClient && !!(await g.refresh()); },
    async setRefresh(v) { rt = v; gTok = { v: "", exp: 0, rt: "" }; await db.set("google", { refreshToken: v }); },
    authUrl: (redirect, state) => AUTH + "?" + new URLSearchParams({ client_id: id, redirect_uri: redirect, response_type: "code", scope: G_SCOPE, access_type: "offline", prompt: "consent", state }),
    async exchange(code, redirect) {
      const r = await fetch(TOKEN, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirect, grant_type: "authorization_code" }), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.refresh_token) return false;
      await g.setRefresh(j.refresh_token);
      if (j.access_token) gTok = { v: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000, rt: j.refresh_token };
      return true;
    },
    async access() {
      const cur = await g.refresh();
      if (gTok.v && gTok.rt === cur && gTok.exp > Date.now() + 60000) return gTok.v;
      const r = await fetch(TOKEN, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: cur, grant_type: "refresh_token" }), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.access_token) throw new Error(j.error === "invalid_grant" ? "Googleとの連携が切れています。設定から連携し直してください" : "Googleの認証に失敗しました（" + (j.error || r.status) + "）");
      gTok = { v: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000, rt: cur };
      return gTok.v;
    },
    async api(method, pathq, data) {
      const r = await fetch(CAL + pathq, { method, headers: Object.assign({ Authorization: "Bearer " + await g.access() }, data ? { "Content-Type": "application/json" } : {}),
        body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(20000) });
      if (r.status === 204) return {};
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error("Googleカレンダーのエラー（" + ((j.error && j.error.message) || r.status) + "）"); e.status = r.status; throw e; }
      return j;
    },
    async create(r) {
      const LJ = { en: "英語", zh: "中国語", ko: "韓国語", vi: "ベトナム語", ja: "日本語" };
      const data = Object.assign({
        summary: "オンライン診療　" + r.name + "（" + r.ref + "）",
        description: ["予約番号：" + r.ref, "区分：" + (r.visit === "follow" ? "再診" : "初診"), r.phone && "電話：" + r.phone, r.email && "メール：" + r.email, LJ[r.lang] && "言語：" + LJ[r.lang]].filter(Boolean).concat("", "予約サイトから自動で登録された予定です。").join("\n"),
        conferenceData: { createRequest: { requestId: r.id + "-" + Date.now().toString(36), conferenceSolutionKey: { type: "hangoutsMeet" } } }
      }, times(r));
      let ev = await g.api("POST", "/calendars/primary/events?conferenceDataVersion=1", data), url = meetOf(ev);
      for (let i = 0; i < 3 && !url && ev.id; i++) { await sleep(800); ev = await g.api("GET", evPath(ev.id)); url = meetOf(ev); } // Meetの発行が少し遅れることがある
      if (!url) { if (ev.id) await g.api("DELETE", evPath(ev.id)).catch(() => {}); throw new Error("MeetのURLを発行できませんでした"); }
      return { url, eventId: ev.id, htmlLink: ev.htmlLink || "", createdAt: new Date().toISOString() };
    },
    async remove(meet) { // 予定を消す（すでに無い場合は成功扱い）
      if (!meet || !meet.eventId || !(await g.ready())) return;
      try { await g.api("DELETE", evPath(meet.eventId)); } catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }
    },
    move: r => g.api("PATCH", evPath(r.meet.eventId), times(r))
  };
  return g;
}
async function patchRec(db, id, fn) { // 最新を読み直してから1件だけ書き換える
  const r = await db.one(id);
  if (r) { fn(r); await db.save(r); }
  return r;
}
// オンライン診療の予約に、まだ無ければ予定とMeetを作る。結果（URLまたはエラー）を予約に記録する
async function ensureMeet(db, g, rec) {
  if (rec.place !== "online" || rec.status === "cancelled" || (rec.meet && rec.meet.url) || !(await g.ready())) return rec;
  let meet = null, err = "";
  try { meet = await g.create(rec); } catch (e) { err = e.message; }
  return (await patchRec(db, rec.id, r => { if (meet) { r.meet = meet; delete r.meetError; } else r.meetError = err; })) || rec;
}

// ---- ログインの合図（署名つき・12時間有効。Cloudflare は記憶を持たないので署名で確かめる）----
const TOKEN_MS = 12 * 60 * 60 * 1000;
const signKey = env => "kc1:" + env.ADMIN_PASSWORD + ":" + env.DB_KEY;
async function makeToken(env, kind, ms) { const p = kind + "." + (Date.now() + ms) + "." + rnd(8); return p + "." + await hmac(signKey(env), p); }
async function checkToken(env, kind, t) {
  const a = String(t || "").split(".");
  if (a.length !== 4 || a[0] !== kind || !(Number(a[1]) > Date.now())) return false;
  return same(a[3], await hmac(signKey(env), a.slice(0, 3).join(".")));
}

const send = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
async function body(req) {
  const t = await req.text();
  if (t.length > 50000) throw new Error("too large");
  return t ? JSON.parse(t) : {};
}

async function api(req, env, p, url) {
  const m = req.method, db = makeDb(env), g = makeG(env, db);
  const ip = req.headers.get("cf-connecting-ip") || "";
  const origin = env.SITE_URL ? String(env.SITE_URL).replace(/\/+$/, "") : url.origin;
  const gPublic = async () => ({ hasClient: g.hasClient, connected: await g.ready(), redirectUri: origin + "/api/google/callback" });

  if (p === "/api/ping") return send(200, { ok: true });
  if (!env.SUPABASE_URL || !env.SUPABASE_KEY || !env.DB_KEY || !env.ADMIN_PASSWORD) return send(503, { error: "setup" });

  if (p === "/api/google/callback" && m === "GET") { // Googleの許可画面から戻ってくる場所
    const q = url.searchParams;
    const back = ok => new Response(null, { status: 302, headers: { Location: "/admin.html?google=" + ok, "Cache-Control": "no-store" } });
    if (!q.get("code") || !(await checkToken(env, "g", q.get("state")))) return back("ng");
    try { return back((await g.exchange(q.get("code"), origin + "/api/google/callback")) ? "ok" : "ng"); } catch (e) { return back("ng"); }
  }

  if (p === "/api/availability" && m === "GET") {
    const s = await getSettings(db);
    return send(200, { closed: s.closed, full: fullMap(await db.slots(dayStr(0)), s.capacity) });
  }

  if (p === "/api/bookings" && m === "POST") { // 患者さんからの予約
    const b = await body(req), who = "book:" + ip;
    if (await db.recent(who, 60 * 60 * 1000) >= 8) return send(429, { error: "busy" }); // 同じ接続元からは1時間に8件まで
    if (!str(b.name, 80) || !str(b.phone, 30) || !/^\S+@\S+\.\S+$/.test(str(b.email, 120)) || !isDate(b.date) || !isTime(b.time) || !isDate(b.dob)) return send(400, { error: "invalid" });
    if (!qComplete(cleanQ(b.q))) return send(400, { error: "invalid" });
    const age = (Date.now() - new Date(b.dob + "T00:00:00Z")) / (365.2425 * 864e5);
    if (age < 20) return send(400, { error: "age" });
    const s = await getSettings(db);
    if (b.date < dayStr(3) || s.closed.includes(b.date) || !slotsFor(b.date).includes(b.time)) return send(409, { error: "full" });
    let rec = newRecord(b, "web");
    if (!(await db.book(rec, s.capacity))) return send(409, { error: "full" }); // 枠の空きは保存先で数え直してから入れる
    await db.hit(who);
    rec = await ensureMeet(db, g, rec); // オンライン診療ならGoogleカレンダーに予定とMeetを作る（失敗しても予約は受け付ける）
    return send(200, { booking: { ref: rec.ref, date: rec.date, time: rec.time, place: rec.place, meetUrl: (rec.meet && rec.meet.url) || "" } });
  }

  if (p === "/api/login" && m === "POST") {
    const b = await body(req), who = "login:" + ip;
    if (await db.recent(who, 15 * 60 * 1000) >= 10) return send(429, { error: "wait" }); // 10回まちがえたら15分待つ
    if (!(await same(String(b.password || ""), env.ADMIN_PASSWORD))) { await db.hit(who); return send(401, { error: "password" }); }
    return send(200, { token: await makeToken(env, "a", TOKEN_MS) });
  }

  if (p.startsWith("/api/admin/")) {
    if (!(await checkToken(env, "a", (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "")))) return send(401, { error: "auth" });
    if (p === "/api/admin/bookings" && m === "GET") return send(200, { bookings: await db.all() });
    if (p === "/api/admin/bookings" && m === "POST") { // 電話予約などを手入力
      const b = await body(req);
      if (!str(b.name, 80) || !isDate(b.date) || !isTime(b.time)) return send(400, { error: "invalid" });
      let rec = newRecord(b, "staff");
      await db.put(rec);
      rec = await ensureMeet(db, g, rec);
      return send(200, { booking: rec });
    }
    if (p === "/api/admin/gconfig" && m === "GET") return send(200, await gPublic());
    if (p === "/api/admin/gauth" && m === "POST") { // Googleの許可画面のURLを作る
      if (!g.hasClient) return send(400, { error: "noconfig" });
      return send(200, { url: g.authUrl(origin + "/api/google/callback", await makeToken(env, "g", 10 * 60 * 1000)) });
    }
    if (p === "/api/admin/gdisconnect" && m === "POST") { await g.setRefresh(""); return send(200, await gPublic()); }
    if (p === "/api/admin/gtest" && m === "POST") {
      if (!(await g.ready())) return send(400, { error: "noconfig" });
      try { await g.api("GET", "/calendars/primary/events?maxResults=1"); } catch (e) { return send(502, { error: "google", detail: e.message }); }
      return send(200, { ok: true });
    }
    const mg = p.match(/^\/api\/admin\/bookings\/([0-9a-f]+)\/meet$/);
    if (mg && m === "POST") { // Meetを作り直す（予約時に作れなかった場合など）
      const r0 = await db.one(mg[1]);
      if (!r0) return send(404, { error: "notfound" });
      if (!(await g.ready())) return send(400, { error: "noconfig" });
      if (r0.place !== "online" || r0.status === "cancelled") return send(400, { error: "invalid" });
      const r = await ensureMeet(db, g, r0);
      if (!(r.meet && r.meet.url)) return send(502, { error: "google", detail: r.meetError || "" });
      return send(200, { booking: r });
    }
    if (p === "/api/admin/mailconfig" && m === "GET") return send(200, mailPublic(await mailConf(db)));
    if (p === "/api/admin/mailconfig" && m === "PUT") {
      const b = await body(req), old = await mailConf(db);
      const nx = { host: str(b.host, 120), port: parseInt(b.port, 10) || 465, user: str(b.user, 200), pass: b.pass ? String(b.pass).slice(0, 200) : old.pass, from: str(b.from, 200), fromName: str(b.fromName, 80) };
      if (nx.from && !okAddr(nx.from)) return send(400, { error: "invalid" });
      await db.set("smtp", nx);
      return send(200, mailPublic(Object.assign({ fromName: "Koyama Internal Medicine Clinic" }, nx)));
    }
    if (p === "/api/admin/mailtest" && m === "POST") {
      const b = await body(req), mc = await mailConf(db);
      if (!mailOk(mc)) return send(400, { error: "noconfig" });
      try { await smtpSend(mc, str(b.to, 200), "テスト送信（こやま内科クリニック 予約管理）", "このメールは予約管理画面からのテスト送信です。\nThis is a test message from the booking admin."); }
      catch (e) { return send(502, { error: "mail", detail: e.message }); }
      return send(200, { ok: true });
    }
    const mx = p.match(/^\/api\/admin\/bookings\/([0-9a-f]+)\/mail$/);
    if (mx && m === "POST") { // 予約確定メールを送る
      const b = await body(req), r0 = await db.one(mx[1]);
      if (!r0) return send(404, { error: "notfound" });
      const mc = await mailConf(db);
      if (!mailOk(mc)) return send(400, { error: "noconfig" });
      const subject = str(b.subject, 200), text = String(b.text || "").slice(0, 10000);
      if (!subject || !text.trim()) return send(400, { error: "invalid" });
      try { await smtpSend(mc, str(b.to, 200), subject, text); }
      catch (e) { return send(502, { error: "mail", detail: e.message }); }
      const r = await patchRec(db, r0.id, x => { x.mailedAt = new Date().toISOString(); if (x.status === "new") x.status = "confirmed"; x.updatedAt = x.mailedAt; });
      return send(200, { booking: r || r0 });
    }
    const mm = p.match(/^\/api\/admin\/bookings\/([0-9a-f]+)$/);
    if (mm) {
      const r = await db.one(mm[1]);
      if (!r) return send(404, { error: "notfound" });
      if (m === "PATCH") {
        const b = await body(req), was = r.date + " " + r.time;
        if (["new", "confirmed", "done", "cancelled"].includes(b.status)) r.status = b.status;
        if (isDate(b.date)) r.date = b.date;
        if (isTime(b.time)) r.time = b.time;
        if (b.memo != null) r.memo = str(b.memo, 1000);
        if (b.mailed === true) r.mailedAt = new Date().toISOString();
        r.updatedAt = new Date().toISOString();
        await db.save(r);
        // Googleカレンダーの予定も合わせる：キャンセルなら消す、日時が変わったら動かす
        let out = r;
        if (r.meet && r.meet.eventId && await g.ready()) {
          if (r.status === "cancelled") {
            let err = ""; try { await g.remove(r.meet); } catch (e) { err = e.message; }
            out = (await patchRec(db, r.id, x => { if (err) x.meetError = err; else { delete x.meet; delete x.meetError; } })) || r;
          } else if (was !== r.date + " " + r.time) {
            let err = ""; try { await g.move(r); } catch (e) { err = e.message; }
            out = (await patchRec(db, r.id, x => { if (err) x.meetError = "予定の日時を変更できませんでした。" + err; else delete x.meetError; })) || r;
          }
        }
        return send(200, { booking: out });
      }
      if (m === "DELETE") {
        await db.del(r.id);
        await g.remove(r.meet).catch(() => {});
        return send(200, { ok: true });
      }
    }
    if (p === "/api/admin/settings" && m === "GET") return send(200, { settings: await getSettings(db) });
    if (p === "/api/admin/settings" && m === "PUT") {
      const b = await body(req);
      const s = { closed: [...new Set((b.closed || []).filter(isDate))].sort(), capacity: Math.min(20, Math.max(1, parseInt(b.capacity, 10) || 1)) };
      await db.set("settings", s);
      return send(200, { settings: s });
    }
  }
  return send(404, { error: "notfound" });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    let p; try { p = decodeURIComponent(url.pathname); } catch (e) { return new Response(null, { status: 400 }); }
    if (p.startsWith("/api/")) {
      try { return await api(req, env, p, url); }
      catch (e) { console.error(JSON.stringify({ at: p, error: String((e && e.message) || e).slice(0, 300) })); return send(/^保存先/.test((e && e.message) || "") ? 502 : 400, { error: /^保存先/.test((e && e.message) || "") ? "storage" : "invalid" }); }
    }
    if (p === "/") return env.ASSETS.fetch(new Request(new URL("/index.html", url), req)); // トップは予約ページ
    return new Response("Not found", { status: 404 }); // ほかの画面と画像は Cloudflare が直接配信する（ここには来ない）
  },
  // 1日1回：予約データの控えを取り、古い回数記録を消す（無料プランの保存先が休止しないための定期アクセスも兼ねる）
  async scheduled(ev, env, ctx) {
    ctx.waitUntil(makeDb(env).snapshot().catch(e => console.error(JSON.stringify({ at: "snapshot", error: String(e.message).slice(0, 300) }))));
  }
};
