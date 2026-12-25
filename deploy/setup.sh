#!/bin/bash
# こやま内科クリニック 予約サイト ― VPS（Ubuntu）への設置
#   使い方：  sudo bash setup.sh 使うドメイン      例： sudo bash setup.sh yoyaku.example.com
#   同じ場所に koyama-booking.tar.gz（まとめる.command で作ったもの）を置いてから実行します。
#   もう一度実行すると、プログラムだけ新しいものに入れ替えます
#   （予約データ data/ と、管理パスワード・メール設定・Googleの鍵 config.json はそのまま残します）。
#   同じサーバーでほかのサイト（更新王・予約王など）が動いていても、そちらの設定は変えません。
set -euo pipefail

DOMAIN="${1:-}"
APP=/opt/koyama-booking
USERNAME=koyamabk
SERVICE=koyama-booking
PORT=8843
HERE="$(cd "$(dirname "$0")" && pwd)"
PACK="$HERE/koyama-booking.tar.gz"

if [ "$(id -u)" != "0" ]; then echo "先頭に sudo を付けて実行してください。"; exit 1; fi
if ! [[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]]; then echo "ドメインを付けて実行してください。 例： sudo bash setup.sh yoyaku.example.com"; exit 1; fi
if [ ! -f "$PACK" ]; then echo "koyama-booking.tar.gz が見つかりません。setup.sh と同じ場所に置いてください。"; exit 1; fi
if ! grep -qi ubuntu /etc/os-release; then echo "Ubuntu 用の手順です。OS を確認してください。"; exit 1; fi

echo "== 1/6 必要なものを入れます =="
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https ufw

echo "== 2/6 Node.js を入れます =="
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  mkdir -p /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -y
  apt-get install -y nodejs
fi
node -v

echo "== 3/6 https 用の中継（Caddy）を入れます =="
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y
  apt-get install -y caddy
  : > /etc/caddy/Caddyfile        # 入れたばかりのときの見本ページは使わない
fi

echo "== 4/6 プログラムを置きます =="
id "$USERNAME" >/dev/null 2>&1 || useradd --system --home "$APP" --shell /usr/sbin/nologin "$USERNAME"
systemctl stop "$SERVICE" 2>/dev/null || true
mkdir -p "$APP/data"
TMP="$(mktemp -d)"
tar -xzf "$PACK" -C "$TMP"
# プログラムと画像は入れ替える（data と config.json には触らない）
rm -rf "$APP/images"; cp -R "$TMP/images" "$APP/images"
cp "$TMP/server.js" "$TMP/set-google-key.js" "$TMP/store.js" "$TMP/index.html" "$TMP/admin.html" "$APP/"
rm -rf "$TMP"
if [ -f "$APP/config.json" ]; then echo "   サーバーの予約データと設定はそのまま残しました。"; fi
chown -R "$USERNAME:$USERNAME" "$APP"
chmod 700 "$APP/data"
[ -f "$APP/config.json" ] && chmod 600 "$APP/config.json"

echo "== 5/6 自動で起動するようにします =="
cat > "/etc/systemd/system/$SERVICE.service" <<UNIT
[Unit]
Description=Koyama Clinic Booking
After=network-online.target
Wants=network-online.target

[Service]
User=$USERNAME
WorkingDirectory=$APP
Environment=PORT=$PORT
Environment=HOST=127.0.0.1
Environment=PROXY=1
Environment=TZ=Asia/Tokyo
UMask=0077
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
TimeoutStopSec=15
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true

[Install]
WantedBy=multi-user.target
UNIT

# このサイトの分だけ別ファイルに書く（ほかのサイトの設定は書き換えない）
mkdir -p /etc/caddy/sites
cat > "/etc/caddy/sites/$SERVICE.caddy" <<CADDY
$DOMAIN {
	encode gzip
	request_body {
		max_size 1MB
	}
	header {
		X-Content-Type-Options nosniff
		X-Frame-Options SAMEORIGIN
		Referrer-Policy strict-origin-when-cross-origin
	}
	header /admin.html X-Robots-Tag "noindex, nofollow"
	reverse_proxy 127.0.0.1:$PORT
}
CADDY
grep -q '^import /etc/caddy/sites/\*\.caddy' /etc/caddy/Caddyfile || printf '\nimport /etc/caddy/sites/*.caddy\n' >> /etc/caddy/Caddyfile
if ! caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
  echo "https の中継の設定に問題があります。次の表示を確認してください："
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile || true
  exit 1
fi

echo "== 6/6 入口を開けて、起動します =="
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null
systemctl daemon-reload
systemctl enable --now "$SERVICE"
systemctl reload caddy 2>/dev/null || systemctl restart caddy
sleep 4
systemctl --no-pager --lines=0 status "$SERVICE" | head -5 || true

echo
echo "設置が終わりました。"
echo "  予約サイト   https://$DOMAIN/"
echo "  管理画面     https://$DOMAIN/admin.html"
if [ -f "$APP/config.json" ]; then
  echo "  管理パスワード   $(node -p 'require(process.argv[1]).adminPassword' "$APP/config.json")"
  echo "  （変えるときは sudo nano $APP/config.json で書き換えて、 sudo systemctl restart $SERVICE ）"
fi
echo
echo "ドメインの DNS（A レコード）がこのサーバーに向いてから数分で https が使えるようになります。"
echo "Googleカレンダー連携の鍵を入れるとき："
echo "  cd $APP && sudo -u $USERNAME node set-google-key.js && sudo systemctl restart $SERVICE"
echo
echo "うまく開かないときは、次の表示を確認してください："
echo "  sudo journalctl -u $SERVICE -n 40 --no-pager"
