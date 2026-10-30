#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step8-ui.log
W=/workspace/workbench-wt/step8-ui
cd $W
echo "=== step8-ui start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step8-ui.txt)" >> $L 2>&1
echo "=== step8-ui exit $? $(date '+%F %T')" >> $L
