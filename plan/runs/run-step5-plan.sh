#!/bin/bash
cd /workspace/workbench-wt/step4-accept
L=/workspace/workbench-plan/runs/step5-plan.log
echo "=== step5-plan start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --permission-mode plan -p "$(cat /workspace/workbench-plan/runs/prompt-step5-plan.txt)" > /workspace/workbench-plan/runs/step5-plan.out 2>>$L
echo "=== step5-plan exit $? $(date '+%F %T')" >> $L
