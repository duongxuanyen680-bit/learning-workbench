#!/bin/bash
cd /workspace/workbench-wt/w2-ui
L=/workspace/workbench-plan/runs/w2-ui.log
echo "=== w2-ui start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve -p "$(cat /workspace/workbench-plan/runs/prompt-w2-ui-resume.txt)" >> $L 2>&1
echo "=== w2-ui exit $? $(date '+%F %T')" >> $L
