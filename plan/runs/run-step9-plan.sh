#!/bin/bash
L=/workspace/workbench-plan/runs/step9-plan.log
echo "=== step9-plan start $(date '+%F %T')" >> $L
cd /workspace/workbench
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 --permission-mode plan -p "$(cat /workspace/workbench-plan/runs/prompt-step9-plan.txt)" > /workspace/workbench-plan/runs/step9-plan.out 2>>$L
echo "=== step9-plan exit $? $(date '+%F %T')" >> $L
