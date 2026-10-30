#!/bin/bash
cd /workspace/workbench-wt/w1-core
L=/workspace/workbench-plan/runs/w1-core.log
echo "=== w1-core start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve -p "$(cat /workspace/workbench-plan/runs/prompt-w1-core.txt)" >> $L 2>&1
echo "=== w1-core exit $? $(date '+%F %T')" >> $L
