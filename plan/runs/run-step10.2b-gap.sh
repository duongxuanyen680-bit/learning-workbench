#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step10.2b-gap.log
cd /workspace/workbench-wt/step10.2b-rebase
echo "=== step10.2b-gap start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step10.2b-gap.txt)" >> $L 2>&1
echo "=== step10.2b-gap exit $? $(date '+%F %T')" >> $L
