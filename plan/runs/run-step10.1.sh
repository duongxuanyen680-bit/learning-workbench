#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step10.1.log
W=/workspace/workbench-wt/step10-fix
cd $W
echo "=== step10.1 start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat /workspace/workbench-plan/STEP10.1-PROMPT.md)" >> $L 2>&1
echo "=== step10.1 exit $? $(date '+%F %T')" >> $L
