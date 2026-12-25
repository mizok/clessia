#!/usr/bin/env bash
# Stop — verification gate.
# If the working tree changed this turn, run the deterministic gates before the agent is
# allowed to end its turn. Red → exit 2, and stderr becomes the agent's next instruction.
#
# Pass-throughs, all deliberate:
#   - stop_hook_active   anti-live-lock guard (mandatory); at most one forced fix round.
#   - clean tree         pure Q&A turns are never gated.
#   - already committed  work committed mid-turn leaves a clean tree and passes ungated.
#   - .claude/ only      agent 設定不是產品碼，改它弄不壞測試（#2253：db-reset 席刻意保留的 settings.json
#                        讓它每輪都跑全套 affected，跟持鎖席搶資源、隨機假紅）。
#   - no affected project 純文件（kb/ 等）改動沒有 project 受影響，typecheck／test 不跑（#3264）。
#   - fulltest lock held 別人持全套鎖時不等、整段不跑（harness／typecheck／test），印一行就放行（#3264：七席同時在線時
#                        每席每回合各跑一次 affected 測試、不拿鎖、多 worker、叫起 daemon，是 swap 爆的
#                        隱形來源之一）。拿得到鎖才跑，跑時 --parallel=1、不叫起 nx daemon。
set -uo pipefail

# hooks/ → agent-harness/ → tools/ → repo root
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
cd "$root" || exit 0

payload=$(cat)
case "$payload" in *'"stop_hook_active":true'*) exit 0 ;; esac

[ -z "$(git status --porcelain -- . ':(exclude).claude')" ] && exit 0

fail() {
  echo "$1" >&2
  echo "" >&2
  echo "收工前請先修好。要跳過這一輪，把 CLESSIA_STOP_GATE=0 帶進環境。" >&2
  exit 2
}

[ "${CLESSIA_STOP_GATE:-1}" = "0" ] && exit 0

# nx daemon 不叫起（#3264）：回合結束就沒人用它，留著只吃記憶體；全程不起比事後 --stop 乾淨
export NX_DAEMON=false
export VITEST_MAX_WORKERS=2   # 12-25：vitest 預設開滿執行緒，十席並行會吃光記憶體

# 全套鎖（同 kb 的 fulltest 鎖慣例）：拿不到就整段跳過、不等——收工驗證不值得讓一席卡著，也不該跟持鎖席搶
# 記憶體。放在 harness 之前：harness 檢查本身高負載下也要 ~20 秒
lock="${CLESSIA_FULLTEST_LOCK:-$HOME/.cache/clessia-fulltest.lock}"
mkdir -p "$(dirname "$lock")"
if ! mkdir "$lock" 2>/dev/null; then
  echo "全套鎖被 $(cat "$lock/who" 2>/dev/null || echo '（不明）') 持有，跳過 stop 驗證" >&2
  exit 0
fi
echo $$ > "$lock/pid"
echo "stop-verify $(basename "$root")" > "$lock/who"
trap 'rm -f "$lock/pid" "$lock/who"; rmdir "$lock" 2>/dev/null' EXIT
trap 'exit 143' TERM INT HUP # hook 逾時被殺時也走 EXIT 放鎖

if ! out=$(node tools/agent-harness/check-harness.mjs 2>&1); then
  fail "✖ harness gate 紅燈：
$out"
fi

# 沒有 project 受影響（純文件）就不必 typecheck／test。放在拿鎖之後：不開 daemon 時這行要現算 project graph
# （約 10 秒），鎖被持有時不該付這筆
[ -z "$(npx nx show projects --affected --base=main 2>/dev/null)" ] && exit 0

# --base is passed explicitly even though nx.json's defaultBase is now `main`: a gate should not
# change behaviour because someone edits nx.json. Belt and braces, not a workaround.
#
# typecheck 必須跟 test 分開跑：它的輸出沒有 vitest 的 `FAIL <spec>` 行，若混進同一條管線交給
# test-gate 判定，基線比對會找不到任何失敗的 spec，於是把型別錯誤當成「沒事」放行。
if ! type_out=$(npx nx affected -t typecheck --base=main --parallel=1 2>&1); then
  fail "✖ typecheck 紅燈：
$(printf '%s' "$type_out" | grep -E 'error TS' | head -20)"
fi

# 測試結果交給基線閘門判定：只有「這一輪新弄壞的」才擋收工，既有紅燈不罰無關的工作。
test_out=$(npx nx affected -t test --base=main --parallel=1 2>&1)
if ! verdict=$(printf '%s' "$test_out" | node tools/agent-harness/test-gate.mjs 2>&1); then
  fail "$verdict

（完整輸出跑 npx nx affected -t test --base=main --parallel=1）"
fi
[ -n "$verdict" ] && echo "$verdict" >&2

exit 0
