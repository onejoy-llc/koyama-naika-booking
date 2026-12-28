#!/bin/bash
# Cloudflare に載せる画面一式（.cf-public）を作る。予約データや設定、サーバー用のファイルは入れない
set -euo pipefail
cd "$(dirname "$0")"
rm -rf .cf-public && mkdir .cf-public
cp index.html admin.html store.js .cf-public/
cp -R images .cf-public/images
cp worker/_headers .cf-public/_headers
find .cf-public -name .DS_Store -delete
