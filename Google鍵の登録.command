#!/bin/bash
# ダブルクリックで、Googleカレンダー連携の鍵（クライアントID・シークレット）を登録します
cd "$(dirname "$0")"
node set-google-key.js
echo "  このウィンドウは閉じてかまいません。"
