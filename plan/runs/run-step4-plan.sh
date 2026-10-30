#!/bin/bash
cd /workspace/workbench-wt/step4
L=/workspace/workbench-plan/runs/step4-plan.log
echo "=== step4-plan start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --permission-mode plan -p "$(cat /workspace/workbench-plan/runs/prompt-step4-plan.txt)" > /workspace/workbench-plan/runs/step4-plan.out 2>>$L
echo "=== step4-plan exit $? $(date '+%F %T')" >> $L
