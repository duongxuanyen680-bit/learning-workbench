#!/bin/bash
cd /workspace/workbench-wt/ui-mono
L=/workspace/workbench-plan/runs/ui-mono.log
echo "=== ui-mono2 start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve -p "$(cat /workspace/workbench-plan/runs/prompt-ui-mono2.txt)" >> $L 2>&1
echo "=== ui-mono2 exit $? $(date '+%F %T')" >> $L
