#!/bin/bash
# ダブルクリックで予約サイトと管理画面を起動します
cd "$(dirname "$0")"
( sleep 1.5; open "http://localhost:8843/admin.html" ) &
node server.js
