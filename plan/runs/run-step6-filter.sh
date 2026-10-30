#!/bin/bash
cd /workspace/workbench-wt/step6-filter
L=/workspace/workbench-plan/runs/step6-filter.log
echo "=== step6-filter start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step6-filter.txt)" >> $L 2>&1
echo "=== step6-filter exit $? $(date '+%F %T')" >> $L
