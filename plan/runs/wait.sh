#!/bin/bash
# usage: wait.sh line ; waits up to 39 min; kill -INT on 15 min stall
L=/workspace/workbench-plan/runs/$1.log
for i in $(seq 1 234); do
  grep "^=== $1 \|=== $1 exit" $L | tail -1 | grep -q "=== $1 exit" && { echo DONE; tail -60 $L; exit 0; }
  S=$HOME/.grok/sessions/%2Fworkspace%2Fworkbench-wt%2F$1; last=$(find $L $S -type f -printf "%T@\n" 2>/dev/null | sort -n | tail -1); age=$(( $(date +%s) - ${last%.*} ))
  if [ $age -gt 900 ]; then echo STALL $age
    for p in $(pgrep -f "grok -m"); do [ "$(readlink /proc/$p/cwd)" = "/workspace/workbench-wt/$1" ] && kill -INT $p && echo killed $p; done
    sleep 20; tail -60 $L; exit 2; fi
  sleep 10
done
echo TIMEOUT; tail -5 $L
