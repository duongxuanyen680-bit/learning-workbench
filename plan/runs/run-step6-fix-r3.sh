#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step6-fix-r3.log
cd /workspace/workbench-wt/step6-fix
echo "=== step6-fix-r3 start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat $R/prompt-step6-fix-r3.txt)" >> $L 2>&1
echo "=== step6-fix-r3 exit $? $(date '+%F %T')" >> $L
