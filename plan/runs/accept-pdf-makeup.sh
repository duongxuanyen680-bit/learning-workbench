#!/bin/bash
# 补跑一遍全量（第 3 遍作废：database-views.test.mjs:670 page.goto 超时，与 09:32:02 vm fork 重合，该文件单跑 3/3 过）
cd /workspace/workbench-wt/fix-pdf-compat
R=/workspace/workbench-plan/runs; P=$R/accept-pdf-makeup; S=$P-status.log
st(){ echo "$(date '+%F %T') $*" >> $S; }
N=${1:-1}
st "BEGIN makeup$N HEAD $(git rev-parse --short HEAD)"
B=$(dmesg 2>/dev/null | grep -c 'virtual machine fork'); echo "baseline count: $B at $(date +%T)" >> $P-vmfork.log
( while sleep 5; do c=$(dmesg 2>/dev/null | grep -c 'virtual machine fork'); if [ "$c" -gt "$B" ]; then echo "$(date '+%F %T') NEW: $(dmesg 2>/dev/null | grep 'virtual machine fork' | tail -n $((c-B)) | tr '\n' ' ')" >> $P-vmfork.log; B=$c; fi; done ) & VF=$!
L=$P-test$N.log; echo "START $(date +%T)" > $L
timeout 2400 bash -c "node scripts/check-licenses.mjs && npm run build -w @workbench/web && node --require ./scripts/patch-dev-stop.cjs --test --test-reporter=tap --test-concurrency=1 \"test/**/*.test.mjs\"" >> $L 2>&1; rc=$?; echo "EXIT $rc $(date +%T)" >> $L
n=$(grep -E '^# tests ' $L | tail -1 | awk '{print $3}'); f=$(grep -E '^# fail ' $L | tail -1 | awk '{print $3}')
if [ "$rc" = 0 ] && [ "${n:-0}" -ge 501 ] && [ "${f:-1}" = 0 ]; then st "makeup$N PASS tests=$n fail=$f $(grep -E '^# duration_ms' $L|tail -1)"; else st "makeup$N FAIL rc=$rc tests=$n fail=$f $(grep -E '^not ok' $L | tr '\n' ';')"; fi
git checkout -- qa/ 2>/dev/null; st "git status: $(git status --short | tr '\n' ' ')"
kill $VF 2>/dev/null; pkill -P $VF 2>/dev/null
st DONE
