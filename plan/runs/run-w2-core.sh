#!/bin/bash
cd /workspace/workbench-wt/w2-core
L=/workspace/workbench-plan/runs/w2-core.log
echo "=== w2-core start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve -p "$(cat /workspace/workbench-plan/runs/prompt-w2-core-resume.txt)" >> $L 2>&1
echo "=== w2-core exit $? $(date '+%F %T')" >> $L
