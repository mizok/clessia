#!/usr/bin/env bash
# CI 專用：起 supabase，擋掉兩種跟改動無關的紅燈（#3456）。
#   tools/ci/supabase-up.sh start -x realtime,…   |   tools/ci/supabase-up.sh db start
#
# - 映像先從 GHCR 拉：CLI 預設的 public.ecr.aws 會回 toomanyrequests（12-25）。GHCR 不行才退回預設來源
# - 先保留 5432x：它們落在 Linux 對外連線隨機借用的範圍（32768–60999），被借走就
#   「failed to bind host port 0.0.0.0:54322: address already in use」（12-24、12-25 各一次）
# - 還是失敗就清掉重來一次；第二次才算紅
set -uo pipefail

# 重試前會刪掉整組容器與資料，只准在 GitHub runner 上跑；本機沒有這個變數，直接停
: "${GITHUB_ENV:?只給 GitHub Actions 用，本機請用 npm run db:start}"

# 後面的步驟（db reset）也會用到映像名，來源要一致，否則又去另一邊拉一次
use_registry() {
  export SUPABASE_INTERNAL_IMAGE_REGISTRY="$1"
  echo "SUPABASE_INTERNAL_IMAGE_REGISTRY=$1" >> "$GITHUB_ENV"
}

sudo sysctl -w net.ipv4.ip_local_reserved_ports=54320-54329

use_registry ghcr.io
supabase "$@" && exit 0

echo '::warning::supabase 第一次沒起來，15 秒後改用預設映像來源重試一次'
supabase stop --no-backup || true
sleep 15
use_registry ''
supabase "$@"
