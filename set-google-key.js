// Googleの鍵（クライアントID・クライアントシークレット）を config.json に登録する
// 使い方：「Google鍵の登録.command」をダブルクリック（または node set-google-key.js）
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const F = path.join(__dirname, "config.json");
let conf = {};
try { conf = JSON.parse(fs.readFileSync(F, "utf8")); } catch (e) {}
const cur = conf.google || {};
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
// 2行まとめて貼り付けられても取りこぼさないよう、入力された行を順番にためておく
const lines = [], waiters = []; let closed = false;
rl.on("line", l => { const w = waiters.shift(); if (w) w(l.trim()); else lines.push(l.trim()); });
rl.on("close", () => { closed = true; waiters.splice(0).forEach(w => w("")); });
const ask = q => new Promise(r => { process.stdout.write(q); if (lines.length) r(lines.shift()); else if (closed) r(""); else waiters.push(r); });

(async () => {
  console.log("\n  Googleカレンダー連携の鍵を登録します。");
  console.log("  Google Cloud Console の「認証情報」→「OAuth クライアント ID」に表示される2つの値を貼り付けてください。");
  console.log("  （何も入れずに Enter を押すと、今の値のままにします）\n");
  if (cur.clientId) console.log("  今のクライアントID: " + cur.clientId + "\n");
  const id = (await ask("  クライアントID: ")) || cur.clientId || "";
  const secret = (await ask("  クライアントシークレット: ")) || cur.clientSecret || "";
  rl.close();
  if (!id || !secret) { console.log("\n  2つとも必要です。登録せずに終了しました。\n"); return; }
  if (!/\.apps\.googleusercontent\.com$/.test(id)) console.log("\n  ※ クライアントIDは通常「….apps.googleusercontent.com」で終わります。貼り付けた値を確認してください。");
  // クライアントIDが変わったら、前のアカウントとの連携は使えないので消す
  conf.google = { clientId: id, clientSecret: secret, refreshToken: id === cur.clientId ? (cur.refreshToken || "") : "" };
  const t = F + ".tmp";
  fs.writeFileSync(t, JSON.stringify(conf, null, 2));
  fs.renameSync(t, F);
  console.log("\n  登録しました（config.json に保存）。");
  console.log("  1. サーバーを起動し直してください（起動.command を閉じて、もう一度開く）。");
  console.log("  2. 管理画面の「設定」→「Googleカレンダー連携」で「Googleと連携する」を押してください。\n");
})();
