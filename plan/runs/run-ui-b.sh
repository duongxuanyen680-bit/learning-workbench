#!/bin/bash
cd /workspace/workbench-wt/ui-b
L=/workspace/workbench-plan/runs/ui-b.log
echo "=== ui-b start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve -p "$(cat /workspace/workbench-plan/runs/prompt-ui-b.txt)" >> $L 2>&1
echo "=== ui-b exit $? $(date '+%F %T')" >> $L
