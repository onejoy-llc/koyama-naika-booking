#!/bin/bash
# サーバーへ送るファイル（koyama-booking.tar.gz）を作ります。ダブルクリックで実行。
# 入るのはプログラムと画像だけです（このパソコンの予約データ・管理パスワード・Googleの鍵は入りません）。
cd "$(dirname "$0")/.." || exit 1
rm -f deploy/koyama-booking.tar.gz
COPYFILE_DISABLE=1 tar -czf deploy/koyama-booking.tar.gz --exclude='.DS_Store' server.js set-google-key.js store.js index.html admin.html images
echo "できました： $(pwd)/deploy/koyama-booking.tar.gz"
ls -lh deploy/koyama-booking.tar.gz | awk '{print "大きさ：", $5}'
read -r -p "Enterで閉じます"
