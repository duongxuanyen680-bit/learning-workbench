#!/bin/bash
cd /workspace/workbench-wt/step10-review
R=/workspace/workbench-plan/runs
for i in 1 2 3; do
  echo "START $(date +%H:%M:%S)" > $R/accept-10.2a-test$i.log
  timeout 2400 npm test >> $R/accept-10.2a-test$i.log 2>&1; echo "EXIT $? $(date +%H:%M:%S)" >> $R/accept-10.2a-test$i.log
done
git checkout -- qa/ 2>/dev/null; git status --short > $R/accept-10.2a-status.log
npm run build > $R/accept-10.2a-build.log 2>&1; echo "EXIT $?" >> $R/accept-10.2a-build.log
( node scripts/check-licenses.mjs; echo "LIC EXIT $?"; node scripts/check-design-md.mjs; echo "DESIGN EXIT $?"; for w in test-identity x-workbench-test-user usr_test_a usr_test_b x-workbench-test-workspace test-main x-workbench-test-now mineru; do echo "$w $(grep -c -- "$w" worker/dist/prod.js)"; done ) > $R/accept-10.2a-lic.log 2>&1
git checkout -- qa/ 2>/dev/null; git status --short >> $R/accept-10.2a-status.log
echo DONE >> $R/accept-10.2a-lic.log
