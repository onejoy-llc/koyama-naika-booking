#!/bin/bash
# Cloudflare へ公開する（画面一式を作り直して、サーバー処理と一緒に送る）
#   初回だけ、先に  npx wrangler login  でCloudflareにログインしておく
set -euo pipefail
cd "$(dirname "$0")"
[ -d node_modules/wrangler ] || npm install
[ -f .dev.vars ] || { echo ".dev.vars（管理パスワードと保存先の合言葉）がありません。"; exit 1; }
./cf-build.sh
npx wrangler deploy --secrets-file .dev.vars
