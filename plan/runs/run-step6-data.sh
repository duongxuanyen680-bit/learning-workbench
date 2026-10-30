#!/bin/bash
cd /workspace/workbench-wt/step6-data
L=/workspace/workbench-plan/runs/step6-data.log
echo "=== step6-data start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step6-data.txt)" >> $L 2>&1
echo "=== step6-data exit $? $(date '+%F %T')" >> $L
