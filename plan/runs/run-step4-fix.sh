#!/bin/bash
cd /workspace/workbench-wt/step4-fix
L=/workspace/workbench-plan/runs/step4-fix.log
echo "=== step4-fix start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step4-fix.txt)" >> $L 2>&1
echo "=== step4-fix exit $? $(date '+%F %T')" >> $L
