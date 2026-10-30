#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/fix-static-stall.log
cd /workspace/workbench-wt/fix-static-stall
echo "=== fix-static-stall start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-fix-static-stall.txt)" >> $L 2>&1
echo "=== fix-static-stall exit $? $(date '+%F %T')" >> $L
