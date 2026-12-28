#!/bin/bash
# ダブルクリックで、いまのファイルの内容を Cloudflare（本番）へ公開します
cd "$(dirname "$0")"
bash cf-deploy.sh
echo
read -r -p "Enterで閉じます"
