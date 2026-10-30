#!/bin/bash
cd /workspace/workbench-wt/step6-fix
L=/workspace/workbench-plan/runs/step6-fix-r3b-accept.log
echo "=== start $(date '+%F %T')" > $L
npm run build -w @workbench/web >> $L 2>&1; echo "webbuild exit $?" >> $L
for i in $(seq 1 10); do node --test --test-concurrency=1 --test-name-pattern='方向键把卡片送到屏幕外|拿起后马上连按方向键' test/database-views.test.mjs > /tmp/arrow-$i.log 2>&1; echo "arrow run $i exit $? $(grep -E '^# (pass|fail)' /tmp/arrow-$i.log | tr '\n' ' ')" >> $L; done
for i in 1 2 3; do node --test --test-concurrency=1 --test-name-pattern='编辑器拖入图片和 PDF' test/library-files.test.mjs > /tmp/edsave-$i.log 2>&1; echo "edsave run $i exit $? $(grep -E '^# (pass|fail)' /tmp/edsave-$i.log | tr '\n' ' ')" >> $L; done
for i in 1 2; do npm test > /tmp/full-$i.log 2>&1; echo "full run $i exit $? $(grep -E '^# (tests|pass|fail|skipped|todo)' /tmp/full-$i.log | tr '\n' ' ')" >> $L; done
npm run build > /tmp/build.log 2>&1; echo "build exit $?" >> $L
node scripts/check-licenses.mjs >> $L 2>&1; echo "licenses exit $?" >> $L
node scripts/check-design-md.mjs >> $L 2>&1; echo "designmd exit $?" >> $L
echo "=== end $(date '+%F %T')" >> $L
