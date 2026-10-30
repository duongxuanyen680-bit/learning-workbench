#!/bin/bash
cd /workspace/workbench-wt/step3-accept
L=/workspace/workbench-plan/runs/step3-accept-fix.log
echo "=== step3-accept-fix start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step3-accept-fix.txt)" >> $L 2>&1
echo "=== step3-accept-fix exit $? $(date '+%F %T')" >> $L
