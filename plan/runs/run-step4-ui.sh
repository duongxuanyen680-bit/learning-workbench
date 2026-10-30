#!/bin/bash
cd /workspace/workbench-wt/step4-ui
L=/workspace/workbench-plan/runs/step4-ui.log
echo "=== step4-ui start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step4-ui.txt)" >> $L 2>&1
echo "=== step4-ui exit $? $(date '+%F %T')" >> $L
