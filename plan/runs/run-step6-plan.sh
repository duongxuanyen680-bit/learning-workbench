#!/bin/bash
cd /workspace/workbench
L=/workspace/workbench-plan/runs/step6-plan.log
echo "=== step6-plan start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --permission-mode plan -p "$(cat /workspace/workbench-plan/runs/prompt-step6-plan.txt)" > /workspace/workbench-plan/runs/step6-plan.out 2>>$L
echo "=== step6-plan exit $? $(date '+%F %T')" >> $L
