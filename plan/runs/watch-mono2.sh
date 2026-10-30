#!/bin/bash
# waits up to 40 min; kills -INT stale (>15min no write in log or worktree) sessions
end=$((SECONDS+2400))
while [ $SECONDS -lt $end ]; do
 done=0
 for x in mono; do
  L=/workspace/workbench-plan/runs/ui-$x.log
  if grep -q "=== ui-${x}2 exit" $L; then done=$((done+1)); continue; fi
  now=$(date +%s); lm=$(stat -c %Y $L)
  wm=$(find /workspace/workbench-wt/ui-$x -path '*/node_modules' -prune -o -type f -newermt "-15 min" -print -quit)
  if [ $((now-lm)) -gt 900 ] && [ -z "$wm" ]; then
   p=$(pgrep -f "grok.*prompt-ui-$x|ui-$x" | head -1); pkill -INT -f "/home/box/.grok/bin/grok.*" -P $(pgrep -f run-ui-${x}2.sh) ; echo "INT ui-$x $(date)"
  fi
 done
 [ $done -eq 1 ] && { echo ALLDONE; exit; }
 sleep 60
done; echo TIMEOUT
