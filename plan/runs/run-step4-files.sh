#!/bin/bash
cd /workspace/workbench-wt/step4-files
L=/workspace/workbench-plan/runs/step4-files.log
echo "=== step4-files start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step4-files.txt)" >> $L 2>&1
echo "=== step4-files exit $? $(date '+%F %T')" >> $L
