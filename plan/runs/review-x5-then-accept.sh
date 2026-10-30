#!/bin/bash
cd /workspace/workbench-wt/step10.2b-rebase
for i in 1 2 3 4 5; do
  node --require ./scripts/patch-dev-stop.cjs --test --test-reporter=tap --test-concurrency=1 test/review.test.mjs > /workspace/workbench-plan/runs/review-x5-$i.log 2>&1
  echo "review run $i rc=$? $(date '+%F %T')" >> /workspace/workbench-plan/runs/review-x5-status.log
done
git checkout -- qa/ 2>/dev/null
cd /workspace/workbench-plan/runs && bash accept-10.2b-n24.sh > accept-10.2b-n24c.out 2>&1
