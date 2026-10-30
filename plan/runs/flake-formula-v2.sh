#!/bin/bash
# 10/29：master(c0a0704, 系统 Chrome) 上公式测试单跑 25 遍，记录 vm fork
R=/workspace/workbench-plan/runs; S=$R/flake-v2-status.log
B=$(dmesg 2>/dev/null | grep -c 'virtual machine fork'); echo "$(date '+%F %T') BEGIN $(git -C /workspace/workbench rev-parse --short HEAD) forks=$B" > $S
cd /workspace/workbench
for i in $(seq 1 25); do
  t0=$(date +%s)
  node --require ./scripts/patch-dev-stop.cjs --test --test-reporter=tap --test-concurrency=1 test/database-formula.test.mjs > $R/flake-v2-$i.log 2>&1; rc=$?
  c=$(dmesg 2>/dev/null | grep -c 'virtual machine fork'); nf=$((c-B)); B=$c
  echo "$(date '+%F %T') run$i rc=$rc fail=$(grep -c '^not ok' $R/flake-v2-$i.log) $(( $(date +%s)-t0 ))s newforks=$nf" >> $S
done
git checkout -- qa/ 2>/dev/null
echo "$(date '+%F %T') DONE" >> $S
