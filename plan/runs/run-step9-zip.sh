#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step9-zip.log
W=/workspace/workbench-wt/step9-zip
cd $W
echo "=== step9-zip start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step9-zip.txt)" >> $L 2>&1
echo "=== step9-zip exit $? $(date '+%F %T')" >> $L
