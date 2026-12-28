#!/bin/bash
# 本番（Cloudflare）に、GoogleのクライアントIDとクライアントシークレットを登録します。
# それぞれ聞かれたら貼り付けて Enter を押してください（画面には表示されません）。
cd "$(dirname "$0")"
echo "1/2 クライアントID を貼り付けて Enter"
npx wrangler secret put GOOGLE_CLIENT_ID
echo "2/2 クライアントシークレット を貼り付けて Enter"
npx wrangler secret put GOOGLE_CLIENT_SECRET
echo
echo "登録しました。管理画面の「設定 → Googleカレンダー連携」で「Googleと連携する」を押してください。"
read -r -p "Enterで閉じます"
