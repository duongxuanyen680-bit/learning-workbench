#!/bin/bash
cd /workspace/workbench-wt/ui-m3
L=/workspace/workbench-plan/runs/ui-m3.log
echo "=== ui-m3 start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve -p "$(cat /workspace/workbench-plan/runs/prompt-ui-m3.txt)" >> $L 2>&1
echo "=== ui-m3 exit $? $(date '+%F %T')" >> $L
