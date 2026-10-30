#!/bin/bash
# 10.2a 一条命令启动：bash run-step10.2a.sh
# 前提：10.1 已合并进 master。可选环境变量 BASELINE_TESTS 覆盖自动读到的测试数。
set -euo pipefail
R=/workspace/workbench-plan/runs
M=/workspace/workbench
W=/workspace/workbench-wt/step10-review
B=step10-review
SRC=/workspace/workbench-plan/STEP10.2a-PROMPT.md
P=$R/prompt-step10.2a.txt
L=$R/step10.2a.log
BL=$R/step10.2a-baseline.log
NL=$R/step10.2a-npmci.log
S=$R/step10.2a-state.json
ts(){ date '+%F %T'; }

# 1. 10.1 必须已合并
git -C "$M" merge-base --is-ancestor step10-fix master || { echo "10.1 (step10-fix) 还没合并进 master，不启动"; exit 1; }
[ -e "$W" ] && { echo "$W 已存在，不覆盖"; exit 1; }
git -C "$M" show-ref --verify --quiet refs/heads/$B && { echo "分支 $B 已存在，不覆盖"; exit 1; }
BASE=$(git -C "$M" rev-parse --short master)

# 2. 从 master 开 worktree，npm ci
git -C "$M" worktree add -b $B "$W" master
cd "$W"
npm ci > "$NL" 2>&1

# 3. 基线（失败不终止，照实写进提示词）
set +e; npm test > "$BL" 2>&1; echo "EXIT $?" >> "$BL"; set -e
git checkout -- qa/ 2>/dev/null || true
T=$(grep -E '^# tests ' "$BL" | tail -1 | awk '{print $3}')
PASS=$(grep -E '^# pass ' "$BL" | tail -1 | awk '{print $3}')
FAIL=$(grep -E '^# fail ' "$BL" | tail -1 | awk '{print $3}')
BASELINE_TESTS=${BASELINE_TESTS:-$T}
[ -n "$BASELINE_TESTS" ] || { echo "读不到测试数，看 $BL"; exit 1; }
RESULT="${PASS:-?} 过 / ${FAIL:-?} 挂（runs/step10.2a-baseline.log，只读；挂的条目要查根因记进 REGRESSIONS.md）"

# 4. 替换占位，生成实际提示词
sed -e "s/BASELINE_TESTS/$BASELINE_TESTS/g" -e "s/BASE_COMMIT/$BASE/g" -e "s|BASELINE_RESULT|$RESULT|g" "$SRC" > "$P"
grep -qE 'BASELINE_TESTS|BASE_COMMIT|BASELINE_RESULT' "$P" && { echo "占位没替换干净"; exit 1; }

# 5. 标准命令后台启动 grok
echo "=== step10.2a start $(ts)" >> "$L"
setsid nohup bash -c "cd '$W' && /home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p \"\$(cat '$P')\" >> '$L' 2>&1; echo \"=== step10.2a exit \$? \$(date '+%F %T')\" >> '$L'" > /dev/null 2>&1 < /dev/null &
RPID=$!
sleep 5
GPID=$(pgrep -P "$RPID" -f '/home/box/.grok/bin/grok' | head -1 || true)

# 6. state.json（session_id 等 grok 建好会话后再补）
cat > "$S" <<J
{
  "step": "10.2a",
  "pid": ${GPID:-null},
  "run_script_pid": $RPID,
  "session_id": null,
  "session_dir_parent": "/home/box/.grok/sessions/%2Fworkspace%2Fworkbench-wt%2Fstep10-review",
  "worktree": "$W",
  "branch": "$B",
  "base": "master $BASE",
  "baseline_tests": $BASELINE_TESTS,
  "baseline_result": "${PASS:-?} pass / ${FAIL:-?} fail",
  "baseline_log": "$BL",
  "npmci_log": "$NL",
  "started_at_taipei": "$(ts)",
  "prompt": "$P",
  "prompt_template": "$SRC",
  "run_script": "$R/run-step10.2a.sh",
  "log": "$L",
  "eta_taipei": null
}
J
echo "started: grok pid=${GPID:-?} state=$S"
