#!/bin/bash
cd /workspace/workbench-wt/step5-data
L=/workspace/workbench-plan/runs/step5-data.log
echo "=== step5-data start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step5-data.txt)" >> $L 2>&1
echo "=== step5-data exit $? $(date '+%F %T')" >> $L
