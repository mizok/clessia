#!/usr/bin/env bash
# 快速通道（#3626）：這次 push 是不是「只含 quick」——是的話 a11y 跳過，其他檢查照跑。
# 流程與誰能走：kb/wiki/architecture/ci.md。判斷不出來一律照跑（往安全的方向）。
#
#   REF=refs/heads/… BEFORE=<push 前的 sha> SHA=<這顆> REPO=owner/name GH_TOKEN=… tools/ci/quick-lane.sh
#
# 印理由給 log 看；有 $GITHUB_OUTPUT 就寫 `quick=true|false` 與 `why=…`，沒有就寫到 stdout（本機試）。
# - 分支（PR 的 CI、整批都是 quick 的預跑 `quick/premerge-…`）：分支名是 `quick/` 開頭＋機械保險。不打 API。
# - main：這次 push 帶進來的每一顆 commit 都對得到 PR（`commits/{sha}/pulls`，squash 那顆也對得到、
#   作者分支被自動刪掉後 head.ref 照樣讀得到——#3626 PR 說明有實測），而且那些 PR 的分支全是 `quick/`，再加機械保險。
# - 其他分支：照跑。
set -uo pipefail
# 原則：任何一個指令非預期失敗＝照跑（不能當成沒命中、不能拿可能過期的值往下算）

out() { echo "$2"; printf 'quick=%s\nwhy=%s\n' "$1" "$2" >> "${GITHUB_OUTPUT:-/dev/stdout}"; }
full() { out false "照跑 a11y：$*"; exit 0; }

# 機械保險：碰到這些就不算小改動，不管分支叫什麼——API、DB、共用型別、CI 與工具、權限（core/）、路由、
# 共用元件（shared/）、全站設定與入口、依賴、全域色票與 token（styles.css：對比正是 a11y 在抓的）
GUARD='^(apps/api/|supabase/|packages/|\.github/|tools/|apps/web/src/app/(core|shared)/|apps/web/src/(app/app\.config\.ts|main\.ts|index\.html|styles\.css)$|package(-lock)?\.json$)|\.routes\.ts$'
guard() {
  local files hit
  files=$(git diff --name-only "$1" "$2") || full "比不出這次改了哪些檔（git diff 失敗）"
  hit=$(printf '%s\n' "${files}" | grep -E "${GUARD}" | head -5)
  [ -n "${hit}" ] && full "動到不能走快速通道的檔：$(echo "${hit}" | tr '\n' ' ')"
}

ZERO=0000000000000000000000000000000000000000
case "${REF}" in
  refs/heads/quick/*)
    # fetch 失敗不能 || true：FETCH_HEAD 可能是別的值（甚至是這條分支自己），diff 變空、保險整個失效
    git fetch --no-tags origin main >/dev/null 2>&1 || full "抓不到 main"
    base=$(git merge-base FETCH_HEAD HEAD 2>/dev/null) || full "找不到跟 main 的分岔點"
    [ "${base}" = "$(git rev-parse HEAD)" ] && full "跟 main 比不出差異"
    guard "${base}" HEAD
    out true "快速通道，跳過 a11y（分支 ${REF#refs/heads/}）"
    ;;
  refs/heads/main)
    { [ -z "${BEFORE}" ] || [ "${BEFORE}" = "${ZERO}" ]; } && full "看不出這次 push 從哪裡開始"
    git cat-file -e "${BEFORE}^{commit}" 2>/dev/null || full "push 前那顆不在這裡（${BEFORE}）"
    commits=$(git rev-list --no-merges "${BEFORE}..${SHA}") || full "列不出這次 push 的 commit（git rev-list 失敗）"
    [ -z "${commits}" ] && full "這次 push 沒有帶進 commit"
    prs=()
    for c in ${commits}; do
      refs=$(gh api "repos/${REPO}/commits/${c}/pulls" -q '.[] | "\(.number) \(.head.ref)"' 2>/dev/null) ||
        full "查不到 ${c:0:9} 屬於哪張 PR（API 失敗）"
      [ -z "${refs}" ] && full "${c:0:9} 對不到 PR"
      while read -r n ref; do
        case "${ref}" in
          quick/*) prs+=("#${n}") ;;
          *) full "${c:0:9} 屬於 #${n}（分支 ${ref}，不是 quick/）" ;;
        esac
      done <<< "${refs}"
    done
    guard "${BEFORE}" "${SHA}"
    out true "快速通道，跳過 a11y（main 這次只含 quick：${prs[*]}）"
    ;;
  *) full "一般分支" ;;
esac
