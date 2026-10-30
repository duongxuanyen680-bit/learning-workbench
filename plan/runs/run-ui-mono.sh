#!/bin/bash
cd /workspace/workbench-wt/ui-mono
L=/workspace/workbench-plan/runs/ui-mono.log
echo "=== ui-mono start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve -p "$(cat /workspace/workbench-plan/runs/prompt-ui-mono.txt)" >> $L 2>&1
echo "=== ui-mono exit $? $(date '+%F %T')" >> $L
