#!/bin/bash
cd /workspace/workbench-wt/master-flake
R=/workspace/workbench-plan/runs; P=$R/flake-formula-master; S=$P-status.log
st(){ echo "$(date '+%F %T') $*" >> $S; }
: > $S; st "BEGIN HEAD $(git rev-parse --short HEAD)"
vmstat -t 1 > $P-vmstat.log 2>&1 & VM=$!
python3 -u -c 'import time,datetime
while True:
    print(datetime.datetime.now().strftime("%F %T.%f"), "wall=%.3f" % time.time(), "mono=%.3f" % time.monotonic(), "uptime=" + open("/proc/uptime").read().split()[0]); time.sleep(1)' > $P-clock.log 2>&1 & CK=$!
B=$(dmesg 2>/dev/null | grep -c 'virtual machine fork'); echo "baseline count: $B at $(date +%T)" > $P-vmfork.log
( while sleep 5; do c=$(dmesg 2>/dev/null | grep -c 'virtual machine fork'); if [ "$c" -gt "$B" ]; then echo "$(date '+%F %T') NEW" >> $P-vmfork.log; B=$c; fi; done ) & VF=$!
for i in $(seq 1 25); do
  L=$P-run$i.log; w0=$(date +%s.%N); m0=$(cut -d' ' -f1 /proc/uptime); echo "START $(date +%T)" > $L
  R5_WORKER_LOG_DIR=$P-worker/run$i NODE_OPTIONS="--require $R/r5-worker-log.cjs" timeout 900 node --require ./scripts/patch-dev-stop.cjs --test --test-concurrency=1 test/database-formula.test.mjs >> $L 2>&1; rc=$?
  w1=$(date +%s.%N); m1=$(cut -d' ' -f1 /proc/uptime)
  n=$(grep -E '^# tests ' $L|tail -1|awk '{print $3}'); f=$(grep -E '^# fail ' $L|tail -1|awk '{print $3}')
  names=$(grep -E '^not ok' $L | tr '\n' ';')
  st "run$i rc=$rc tests=$n fail=$f wall=$(echo "$w1-$w0"|bc)s mono=$(echo "$m1-$m0"|bc)s $names"
  git checkout -- qa/ 2>/dev/null
done
kill $VM $VF $CK 2>/dev/null; pkill -P $VF 2>/dev/null
st "vmfork events: $(grep -c NEW $P-vmfork.log)"; st DONE
