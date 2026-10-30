#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step10-2c-2.log
cd /workspace/workbench-wt/step10-2c-2
echo "=== step10-2c-2 start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step10-2c-2.txt)" >> $L 2>&1
echo "=== step10-2c-2 exit $? $(date '+%F %T')" >> $L
