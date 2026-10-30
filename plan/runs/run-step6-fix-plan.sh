#!/bin/bash
cd /workspace/workbench
L=/workspace/workbench-plan/runs/step6-fix-plan.log
echo "=== step6-fix-plan start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --permission-mode plan -p "$(cat /workspace/workbench-plan/runs/prompt-step6-fix-plan.txt)" > /workspace/workbench-plan/runs/step6-fix-plan.out 2>>$L
echo "=== step6-fix-plan exit $? $(date '+%F %T')" >> $L
