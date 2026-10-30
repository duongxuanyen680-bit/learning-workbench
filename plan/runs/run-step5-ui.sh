#!/bin/bash
cd /workspace/workbench-wt/step5-ui
L=/workspace/workbench-plan/runs/step5-ui.log
echo "=== step5-ui start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step5-ui.txt)" >> $L 2>&1
echo "=== step5-ui exit $? $(date '+%F %T')" >> $L
