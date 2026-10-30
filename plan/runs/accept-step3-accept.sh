set -x
cd /workspace/workbench-wt/step3-accept
npm test 2>&1 | tail -15
npm run build 2>&1 | tail -5; echo BUILD_EXIT=${PIPESTATUS[0]}
node scripts/check-licenses.mjs 2>&1 | tail -5; echo LIC_EXIT=${PIPESTATUS[0]}
node scripts/check-design-md.mjs 2>&1 | tail -5; echo DMD_EXIT=${PIPESTATUS[0]}
grep -cE 'x-workbench-test-user|usr_test|test-identity' worker/dist/prod.js
grep -c @blocknote/xl- package-lock.json
git diff 98dac90 -- test | grep -cE '^-.*(test\(|assert|expect)'
git diff 98dac90 | grep -E '^\+.*(\.skip|\.only|console\.log)'
echo ACCEPT_DONE
