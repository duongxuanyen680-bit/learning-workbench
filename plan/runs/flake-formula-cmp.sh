#!/bin/bash
# 公式测试文件两边各单跑 25 遍对比（串行）
R=/workspace/workbench-plan/runs
for side in rebase master; do
  if [ $side = rebase ]; then D=/workspace/workbench-wt/step10.2b-rebase; else D=/workspace/workbench; fi
  cd $D
  for i in $(seq 1 25); do
    t0=$(date +%s.%N)
    node --test --test-reporter=tap test/database-formula.test.mjs > $R/flake-cmp-$side-$i.log 2>&1; rc=$?
    echo "$(date +%T) $side run$i rc=$rc $(grep -c '^not ok' $R/flake-cmp-$side-$i.log)fail $(echo "$(date +%s.%N)-$t0"|bc)s" >> $R/flake-cmp-status.log
  done
done
echo DONE >> $R/flake-cmp-status.log
