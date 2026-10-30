#!/bin/bash
cd /workspace/workbench-wt/ui-c
L=/workspace/workbench-plan/runs/ui-c.log
echo "=== ui-c start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve -p "$(cat /workspace/workbench-plan/runs/prompt-ui-c.txt)" >> $L 2>&1
echo "=== ui-c exit $? $(date '+%F %T')" >> $L
