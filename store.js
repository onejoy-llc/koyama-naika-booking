// 予約データの読み書き。サーバー（node server.js）があればそこへ保存し、
// 無い場所（GitHub Pages など）では、このブラウザの中だけに保存する「デモ表示」になる。
const KC = (() => {
  const LS_B = "kc_bookings", LS_S = "kc_settings";
  let mode = null;
  const ls = {
    get(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  };
  const defS = () => Object.assign({ closed: [], capacity: 1 }, ls.get(LS_S, {}));
  const tok = () => { try { return sessionStorage.getItem("kc_tok") || ""; } catch (e) { return ""; } };
  const setTok = t => { try { t ? sessionStorage.setItem("kc_tok", t) : sessionStorage.removeItem("kc_tok"); } catch (e) {} };

  async function detect() {
    if (mode) return mode;
    try { const r = await fetch("api/ping", { cache: "no-store" }); mode = r.ok && (await r.json()).ok ? "server" : "demo"; }
    catch (e) { mode = "demo"; }
    return mode;
  }
  async function api(method, url, data, auth) {
    try {
      const h = {}; if (data) h["Content-Type"] = "application/json"; if (auth) h.Authorization = "Bearer " + tok();
      const r = await fetch(url, { method, headers: h, body: data ? JSON.stringify(data) : undefined, cache: "no-store" });
      let j = {}; try { j = await r.json(); } catch (e) {}
      if (!r.ok) { if (r.status === 401 && auth) setTok(""); return { error: j.error || "http" + r.status, detail: j.detail || "" }; }
      return j;
    } catch (e) { return { error: "network" }; }
  }
  function fullMap(list, cap) {
    const c = {}, full = {};
    for (const b of list) { if (b.status === "cancelled") continue; const k = b.date + " " + b.time; c[k] = (c[k] || 0) + 1; }
    for (const k in c) if (c[k] >= cap) { const [d, t] = k.split(" "); (full[d] = full[d] || []).push(t); }
    return full;
  }
  const rid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), x => x.toString(16).padStart(2, "0")).join("");
  function demoRecord(b, source) {
    return Object.assign({ jp: "", lang: "", dob: "", phone: "", email: "", note: "", memo: "", place: "clinic", visit: "first" }, b, {
      id: rid(8), ref: "K" + (100000 + Math.floor(Math.random() * 900000)), createdAt: new Date().toISOString(),
      status: source === "web" ? "new" : "confirmed", source
    });
  }

  return {
    detect,
    async availability() {
      if (await detect() === "server") { const r = await api("GET", "api/availability"); return r.error ? { closed: [], full: {} } : r; }
      const s = defS(); return { closed: s.closed, full: fullMap(ls.get(LS_B, []), s.capacity) };
    },
    async createBooking(b) {
      if (await detect() === "server") { const r = await api("POST", "api/bookings", b); return r.error ? r : { mode: "server", booking: r.booking, meetUrl: r.booking.meetUrl || "" }; }
      const s = defS(), list = ls.get(LS_B, []);
      if ((fullMap(list, s.capacity)[b.date] || []).includes(b.time)) return { error: "full" };
      const rec = demoRecord(b, "web");
      if (rec.place === "online") rec.meet = { url: "https://meet.google.com/xxx-xxxx-xxx", demo: true }; // デモ表示用の見本
      list.push(rec); ls.set(LS_B, list);
      return { mode: "demo", booking: rec, meetUrl: rec.meet ? rec.meet.url : "", meetDemo: true };
    },
    // ---- 管理画面用 ----
    async authed() { return await detect() === "demo" || !!tok(); },
    async login(pw) {
      if (await detect() === "demo") return { ok: true };
      const r = await api("POST", "api/login", { password: pw });
      if (r.error) return r; setTok(r.token); return { ok: true };
    },
    logout() { setTok(""); },
    async list() {
      if (await detect() === "server") return api("GET", "api/admin/bookings", null, true);
      return { bookings: ls.get(LS_B, []) };
    },
    async adminCreate(b) {
      if (await detect() === "server") return api("POST", "api/admin/bookings", b, true);
      const list = ls.get(LS_B, []), rec = demoRecord(b, "staff"); list.push(rec); ls.set(LS_B, list); return { booking: rec };
    },
    async update(id, patch) {
      if (await detect() === "server") return api("PATCH", "api/admin/bookings/" + id, patch, true);
      const list = ls.get(LS_B, []), r = list.find(x => x.id === id); if (!r) return { error: "notfound" };
      patch = Object.assign({}, patch); if (patch.mailed) { patch.mailedAt = new Date().toISOString(); } delete patch.mailed;
      Object.assign(r, patch, { updatedAt: new Date().toISOString() }); ls.set(LS_B, list); return { booking: r };
    },
    async remove(id) {
      if (await detect() === "server") return api("DELETE", "api/admin/bookings/" + id, null, true);
      ls.set(LS_B, ls.get(LS_B, []).filter(x => x.id !== id)); return { ok: true };
    },
    // ---- Googleカレンダー（オンライン診療のMeet）----
    async gStatus() {
      if (await detect() === "server") { const r = await api("GET", "api/admin/gconfig", null, true); return r.error ? { connected: false } : r; }
      return { connected: false, demo: true };
    },
    async saveG(c) { return api("PUT", "api/admin/gconfig", c, true); },
    async gAuth() { return api("POST", "api/admin/gauth", {}, true); },
    async gDisconnect() { return api("POST", "api/admin/gdisconnect", {}, true); },
    async gTest() { return api("POST", "api/admin/gtest", {}, true); },
    async makeMeet(id) { return api("POST", "api/admin/bookings/" + id + "/meet", {}, true); },
    // ---- メール ----
    async mailStatus() {
      if (await detect() === "server") { const r = await api("GET", "api/admin/mailconfig", null, true); return r.error ? { configured: false } : r; }
      return { configured: false, demo: true };
    },
    async saveMailConfig(c) { return api("PUT", "api/admin/mailconfig", c, true); },
    async testMail(to) { return api("POST", "api/admin/mailtest", { to }, true); },
    async sendMail(id, m) { return api("POST", "api/admin/bookings/" + id + "/mail", m, true); },
    async getSettings() {
      if (await detect() === "server") return api("GET", "api/admin/settings", null, true);
      return { settings: defS() };
    },
    async saveSettings(s) {
      if (await detect() === "server") return api("PUT", "api/admin/settings", s, true);
      ls.set(LS_S, s); return { settings: s };
    }
  };
})();
