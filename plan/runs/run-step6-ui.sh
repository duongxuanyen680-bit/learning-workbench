#!/bin/bash
cd /workspace/workbench-wt/step6-ui
L=/workspace/workbench-plan/runs/step6-ui.log
echo "=== step6-ui start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step6-ui.txt)" >> $L 2>&1
echo "=== step6-ui exit $? $(date '+%F %T')" >> $L
