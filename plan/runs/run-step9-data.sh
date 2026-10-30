#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step9-data.log
W=/workspace/workbench-wt/step9-data
cd $W
echo "=== step9-data start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step9-data.txt)" >> $L 2>&1
echo "=== step9-data exit $? $(date '+%F %T')" >> $L
