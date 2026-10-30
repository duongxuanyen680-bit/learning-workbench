#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step10-2d-1.log
BASE=$(git -C /workspace/workbench rev-parse master)
cd /workspace/workbench-wt/step10-2d-1
echo "=== step10-2d-1 start $(date '+%F %T') base $BASE" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step10-2d-1.txt)" >> $L 2>&1
echo "=== step10-2d-1 exit $? $(date '+%F %T')" >> $L
