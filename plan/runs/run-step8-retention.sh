#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step8-retention.log
W=/workspace/workbench-wt/step8-retention
cd $W
echo "=== step8-retention start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step8-retention.txt)" >> $L 2>&1
echo "=== step8-retention exit $? $(date '+%F %T')" >> $L
