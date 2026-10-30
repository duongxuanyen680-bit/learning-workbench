#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/fix-ackedref.log
cd /workspace/workbench-wt/fix-ackedref
echo "=== fix-ackedref start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-fix-ackedref.txt)" >> $L 2>&1
echo "=== fix-ackedref exit $? $(date '+%F %T')" >> $L
