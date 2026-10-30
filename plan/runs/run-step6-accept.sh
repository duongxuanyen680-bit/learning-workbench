#!/bin/bash
cd /workspace/workbench-wt/step6-accept
L=/workspace/workbench-plan/runs/step6-accept.log
echo "=== step6-accept start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step6-accept.txt)" >> $L 2>&1
echo "=== step6-accept exit $? $(date '+%F %T')" >> $L
