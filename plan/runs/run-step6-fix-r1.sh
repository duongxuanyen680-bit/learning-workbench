#!/bin/bash
cd /workspace/workbench-wt/step6-filter
L=/workspace/workbench-plan/runs/step6-fix.log
echo "=== step6-fix start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step6-fix.txt)" >> $L 2>&1
echo "=== step6-fix exit $? $(date '+%F %T')" >> $L
