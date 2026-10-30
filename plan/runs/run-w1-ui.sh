#!/bin/bash
cd /workspace/workbench-wt/w1-ui
L=/workspace/workbench-plan/runs/w1-ui.log
echo "=== w1-ui start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve -p "$(cat /workspace/workbench-plan/runs/prompt-w1-ui.txt)" >> $L 2>&1
echo "=== w1-ui exit $? $(date '+%F %T')" >> $L
