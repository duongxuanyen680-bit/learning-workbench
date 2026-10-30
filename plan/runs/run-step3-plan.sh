#!/bin/bash
cd /workspace/workbench-wt/step3
L=/workspace/workbench-plan/runs/step3-plan.log
echo "=== step3-plan start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --permission-mode plan -p "$(cat /workspace/workbench-plan/runs/prompt-step3-plan.txt)" > /workspace/workbench-plan/runs/step3-plan.out 2>>$L
echo "=== step3-plan exit $? $(date '+%F %T')" >> $L
