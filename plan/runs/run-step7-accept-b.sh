#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step7-accept-b.log
W=/workspace/workbench-wt/step7-accept
cd $W
echo "=== step7-accept-b start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step7-accept-b.txt)" >> $L 2>&1
echo "=== step7-accept-b exit $? $(date '+%F %T')" >> $L
