#!/bin/bash
cd /workspace/workbench-wt/ui-m2
L=/workspace/workbench-plan/runs/ui-m2.log
echo "=== ui-m2 start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve -p "$(cat /workspace/workbench-plan/runs/prompt-ui-m2.txt)" >> $L 2>&1
echo "=== ui-m2 exit $? $(date '+%F %T')" >> $L
