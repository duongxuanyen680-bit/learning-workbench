#!/bin/bash
cd /workspace/workbench-wt/step4-accept
L=/workspace/workbench-plan/runs/step4-accept.log
echo "=== step4-accept start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step4-accept.txt)" >> $L 2>&1
echo "=== step4-accept exit $? $(date '+%F %T')" >> $L
