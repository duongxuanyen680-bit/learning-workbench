#!/bin/bash
cd /workspace/workbench-wt/step10-2c-2
# 10.2c-2v: 停机分类器 v2（Muse 补丁 1793277681.440419）。作废遍不计入连续三遍、补跑全量重计；只认零失败零作废的连续三遍。
# Node 24.22.1（10/28 电脑更新后）不再接受目录参数 test/，改用等价 glob（test/ 下 38 个文件全是 *.test.mjs）并固定 tap 输出；仓库代码未改
R=/workspace/workbench-plan/runs; P=$R/accept-10-2c-2v; S=$P-status.log
st(){ echo "$(date '+%F %T') $*" >> $S; }
: > $S; st "BEGIN HEAD $(git rev-parse --short HEAD) classifier=$(sha1sum $R/classify-2v2.py | cut -c1-10) voids_carried=${VOIDS0:-0}"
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
ALL=1; good=0; i=0; voids=${VOIDS0:-0}  # 2v 轮作废累计（重启不清零，Muse 1793280214.071469）
TS='import sys,time
for l in sys.stdin: sys.stdout.write("%.3f\tmono=%.3f\t%s"%(time.time(),time.monotonic(),l)); sys.stdout.flush()'
MAXF=3; MAXFILES=3  # 受害条数/文件数阈值：任一超过即整遍作废并查环境（待主线确认）
while [ $good -lt 3 ]; do
  i=$((i+1)); L=$P-test$i.log; echo "START $(date +%T)" > $L
  set -o pipefail
  MONO_EVENTS_DIR=$P-events/run$i R5_WORKER_LOG_DIR=$P-worker/run$i NODE_OPTIONS="--require $R/r10.2b-worker-log.cjs --require $R/test-mono-2v.cjs" timeout 3600 bash -c "node scripts/check-licenses.mjs && npm run build -w @workbench/web && node --require ./scripts/patch-dev-stop.cjs --test --test-reporter=tap --test-concurrency=1 \"test/**/*.test.mjs\"" 2>&1 | python3 -u -c "$TS" >> $L; rc=$?; set +o pipefail; echo "EXIT $rc $(date +%T)" >> $L
  n=$(grep -aP '\t# tests ' $L | tail -1 | awk '{print $NF}'); f=$(grep -aP '\t# fail ' $L | tail -1 | awk '{print $NF}')
  git checkout -- qa/ 2>/dev/null
  if [ "$rc" = 0 ] && [ "${n:-0}" -ge 549 ] && [ "${f:-1}" = 0 ]; then good=$((good+1)); st "test$i PASS tests=$n fail=0 (clean $good/3)"; continue; fi
  st "test$i FAIL rc=$rc tests=$n fail=$f -> classifying (v2)"
  C="python3 $R/classify-2v2.py $L $P-clock.log --events $P-events/run$i --worker-dir $P-worker/run$i --vmfork $P-vmfork.log"
  $C > $P-test$i-classify.jsonl
  while read -r j; do st "  test$i failure: $j"; done < $P-test$i-classify.jsonl
  nf=$(grep -c . $P-test$i-classify.jsonl); nv=$(grep -c '"verdict": "停机受害"' $P-test$i-classify.jsonl)
  if [ "${n:-0}" -lt 549 ] || [ "$nf" = 0 ] || [ "$nf" != "${f:-x}" ]; then st "test$i REAL FAIL (count<549 / unparsed / classified $nf != fail $f)"; ALL=0; break; fi
  if [ "$nv" != "$nf" ]; then st "test$i REAL FAIL ($((nf-nv)) 条真失败或待查，fail-closed，不作废)"; ALL=0; break; fi
  files=$(grep -oP '"file": "\K[^"]+' $P-test$i-classify.jsonl | sort -u); nfile=$(echo "$files" | wc -l)
  good=0; voids=$((voids+1))
  if [ $nf -gt $MAXF ] || [ $nfile -gt $MAXFILES ]; then st "test$i VOID (受害 $nf 条/$nfile 文件超阈 $MAXF/$MAXFILES，查环境) makeup $voids/2，连续计数清零"
  else
    echo '{}' > $P-test$i-reruns.json
    for tf in $files; do
      RL=$P-test$i-rerun-$(basename $tf).log
      MONO_EVENTS_DIR=$P-events/run$i-rerun NODE_OPTIONS="--require $R/test-mono-2v.cjs" node --require ./scripts/patch-dev-stop.cjs --test --test-reporter=tap --test-concurrency=1 "$tf" 2>&1 | python3 -u -c "$TS" > $RL; r=${PIPESTATUS[0]}
      git checkout -- qa/ 2>/dev/null
      python3 -c 'import json,sys;p,f,r,l=sys.argv[1:5];d=json.load(open(p));d[f]=dict(rc=int(r),head=sys.argv[5] if len(sys.argv)>5 else "",log=l,result="PASS" if r=="0" else "FAIL");json.dump(d,open(p,"w"),ensure_ascii=False)' $P-test$i-reruns.json $tf $r $RL $(git rev-parse --short HEAD)
      [ $r = 0 ] && st "  test$i rerun $tf PASS (same HEAD, 1 次)" || st "  test$i rerun $tf FAIL rc=$r"
    done
    $C --reruns $P-test$i-reruns.json > $P-test$i-classify.jsonl
    if grep -q '"result": "FAIL"' $P-test$i-reruns.json; then st "test$i REAL FAIL (受害文件单跑不过)"; ALL=0; break; fi
    st "test$i VOID (全部 $nf 条为停机受害且单跑过；本遍不计数) makeup $voids/2，连续计数清零"
  fi
  [ $voids -gt 2 ] && { st "STOPPED: 补满 2 遍仍有受害，停下修环境，终态由主线拍板"; ALL=0; break; }
done
[ $i -ge 1 ] && [ $good = 3 ] || ALL=0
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
st "voids=$voids passes_run=$i"
[ $ALL = 1 ] && st "CLEAN PASS (连续三遍零失败零作废；本次作废 $voids 遍)" || st "OVERALL FAIL"; st DONE
