#!/bin/bash
cd /workspace/workbench
L=/workspace/workbench-plan/runs/step7-plan.log
echo "=== step7-plan start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 --permission-mode plan -p "$(cat /workspace/workbench-plan/runs/prompt-step7-plan.txt)" > /workspace/workbench-plan/runs/step7-plan.out 2>>$L
echo "=== step7-plan exit $? $(date '+%F %T')" >> $L
