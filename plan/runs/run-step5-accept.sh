#!/bin/bash
cd /workspace/workbench-wt/step5-accept
L=/workspace/workbench-plan/runs/step5-accept.log
echo "=== step5-accept start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step5-accept.txt)" >> $L 2>&1
echo "=== step5-accept exit $? $(date '+%F %T')" >> $L
