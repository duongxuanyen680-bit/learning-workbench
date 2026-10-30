#!/bin/bash
cd /workspace/workbench-wt/step9-zip
npm test > /workspace/workbench-plan/runs/accept-9.4-test.log 2>&1; echo "EXIT $?" >> /workspace/workbench-plan/runs/accept-9.4-test.log
npm run build > /workspace/workbench-plan/runs/accept-9.4-build.log 2>&1; echo "EXIT $?" >> /workspace/workbench-plan/runs/accept-9.4-build.log
( node scripts/check-licenses.mjs; echo "LIC EXIT $?"; node scripts/check-design-md.mjs; echo "DESIGN EXIT $?"; for w in test-identity x-workbench-test-user usr_test_a usr_test_b x-workbench-test-workspace test-main x-workbench-test-now; do echo "$w $(grep -c -- "$w" worker/dist/prod.js)"; done ) > /workspace/workbench-plan/runs/accept-9.4-lic.log 2>&1
echo DONE >> /workspace/workbench-plan/runs/accept-9.4-lic.log
