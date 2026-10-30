#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step8-data.log
W=/workspace/workbench-wt/step8-data
cd $W
echo "=== step8-data start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step8-data.txt)" >> $L 2>&1
echo "=== step8-data exit $? $(date '+%F %T')" >> $L
