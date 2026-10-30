#!/bin/bash
cd /workspace/workbench-wt/step10-2c-2
# Node 24.22.1（10/28 电脑更新后）不再接受目录参数 test/，改用等价 glob（test/ 下 38 个文件全是 *.test.mjs）并固定 tap 输出；仓库代码未改
R=/workspace/workbench-plan/runs; P=$R/accept-10-2c-2g; S=$P-status.log
st(){ echo "$(date '+%F %T') $*" >> $S; }
: > $S; st "BEGIN HEAD $(git rev-parse --short HEAD)"
# static gate vs master 9da1fa6: added lines in test/ and scripts/
add=$(git diff 9da1fa6 -- test scripts | grep -E '^\+' | grep -vE '^\+\+\+')
for pat in '\.skip\b' '\.only\b' 'skip:' 'only:' 'console\.log' 'waitForTimeout' 'retries' 'retry'; do c=$(echo "$add" | grep -cE "$pat"); [ "$c" != 0 ] && { st "static $pat=$c"; echo "$add" | grep -E "$pat" >> $P-static.log; }; done
echo "$add" | grep -nE 'timeout: *[0-9]+' > $P-timeouts.log; st "added timeout literals: $(wc -l < $P-timeouts.log) (see $P-timeouts.log)"
git diff 9da1fa6 -- test | grep -E '^-' | grep -vE '^---' | grep -E 'assert|expect' > $P-removed-asserts.log; st "removed assert lines: $(wc -l < $P-removed-asserts.log)"
vmstat -t 1 > $P-vmstat.log 2>&1 & VM=$!
# (i) pause monitor: wall clock + CLOCK_MONOTONIC (/proc/uptime) every second
python3 -u -c 'import time,datetime
while True:
    print(datetime.datetime.now().strftime("%F %T.%f"), "wall=%.3f" % time.time(), "mono=%.3f" % time.monotonic(), "uptime=" + open("/proc/uptime").read().split()[0]); time.sleep(1)' > $P-clock.log 2>&1 & CK=$!
B=$(dmesg 2>/dev/null | grep -c 'virtual machine fork'); echo "baseline count: $B at $(date +%T)" > $P-vmfork.log
( while sleep 5; do c=$(dmesg 2>/dev/null | grep -c 'virtual machine fork'); if [ "$c" -gt "$B" ]; then echo "$(date '+%F %T') NEW: $(dmesg 2>/dev/null | grep 'virtual machine fork' | tail -n $((c-B)) | tr '\n' ' ')" >> $P-vmfork.log; B=$c; fi; done ) & VF=$!
ALL=1; good=0; i=0; voids=0
TS='import sys,time
for l in sys.stdin: sys.stdout.write("%.3f\t%s"%(time.time(),l)); sys.stdout.flush()'
while [ $good -lt 3 ]; do
  i=$((i+1)); L=$P-test$i.log; echo "START $(date +%T)" > $L
  set -o pipefail
  R5_WORKER_LOG_DIR=$P-worker/run$i NODE_OPTIONS="--require $R/r10.2b-worker-log.cjs" timeout 3600 bash -c "node scripts/check-licenses.mjs && npm run build -w @workbench/web && node --require ./scripts/patch-dev-stop.cjs --test --test-reporter=tap --test-concurrency=1 \"test/**/*.test.mjs\"" 2>&1 | python3 -u -c "$TS" >> $L; rc=$?; set +o pipefail; echo "EXIT $rc $(date +%T)" >> $L
  n=$(grep -aP '^[\d.]+\t# tests ' $L | tail -1 | awk '{print $4}'); f=$(grep -aP '^[\d.]+\t# fail ' $L | tail -1 | awk '{print $4}')
  git checkout -- qa/ 2>/dev/null
  if [ "$rc" = 0 ] && [ "${n:-0}" -ge 549 ] && [ "${f:-1}" = 0 ]; then st "test$i PASS tests=$n fail=$f"; good=$((good+1)); continue; fi
  st "test$i FAIL rc=$rc tests=$n fail=$f -> classifying"
  python3 $R/classify-2g.py $L $P-clock.log > $P-test$i-classify.jsonl
  while read -r j; do st "  test$i failure: $j"; done < $P-test$i-classify.jsonl
  nf=$(wc -l < $P-test$i-classify.jsonl); nv=$(grep -c '"停机受害"' $P-test$i-classify.jsonl)
  if [ "${n:-0}" -lt 549 ] || [ "$nf" = 0 ] || [ "$nv" != "$nf" ] || [ "$nf" != "${f:-x}" ]; then st "test$i REAL FAIL (non-victim failure, count<549, or unparsed)"; ALL=0; break; fi
  files=$(grep -oP '"file": "\K[^"]+' $P-test$i-classify.jsonl | sort -u); nfile=$(echo "$files" | wc -l)
  if [ $nfile -gt 3 ]; then voids=$((voids+1)); st "test$i VOID ($nfile victim files) makeup $voids/2"; [ $voids -gt 2 ] && { st "too many voids"; ALL=0; break; }; continue; fi
  pass=1
  for tf in $files; do
    node --require ./scripts/patch-dev-stop.cjs --test --test-reporter=tap --test-concurrency=1 "$tf" > $P-test$i-rerun-$(basename $tf).log 2>&1; r=$?
    git checkout -- qa/ 2>/dev/null
    [ $r = 0 ] && st "  test$i rerun $tf PASS" || { st "  test$i rerun $tf FAIL rc=$r"; pass=0; }
  done
  [ $pass = 1 ] && { st "test$i PASS (victims rerun OK)"; good=$((good+1)); } || { st "test$i REAL FAIL (rerun failed)"; ALL=0; break; }
done
npm run build > $P-build.log 2>&1; rc=$?; echo "EXIT $rc" >> $P-build.log
grep -q dry-run $P-build.log && [ $rc = 0 ] && st "build PASS (dry-run seen)" || { st "build FAIL rc=$rc"; ALL=0; }
node scripts/check-licenses.mjs > $P-lic.log 2>&1 && st "licenses PASS" || { st "licenses FAIL"; ALL=0; }
node scripts/check-design-md.mjs > $P-design.log 2>&1 && st "design-md PASS" || { st "design-md FAIL"; ALL=0; }
node scripts/check-subject-contrast.mjs > $P-contrast.log 2>&1 && st "contrast PASS" || { st "contrast FAIL"; ALL=0; }
bad=0; for w in test-identity x-workbench-test-user usr_test_a usr_test_b x-workbench-test-workspace test-main x-workbench-test-now mineru; do c=$(grep -c -- "$w" worker/dist/prod.js); [ "$c" != 0 ] && { st "prodjs word $w=$c"; bad=1; }; done
[ $bad = 0 ] && st "prodjs PASS" || { st "prodjs FAIL"; ALL=0; }
git checkout -- qa/ 2>/dev/null; st "git status: $(git status --short | tr '\n' ' ')"
kill $VM $VF $CK 2>/dev/null; pkill -P $VF 2>/dev/null
st "vmfork events in window: $(grep -c NEW $P-vmfork.log)"
[ $ALL = 1 ] && st "ALL PASS" || st "OVERALL FAIL"; st DONE
