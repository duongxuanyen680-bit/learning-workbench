#!/bin/bash
cd /workspace/workbench-wt/step3-blocks
L=/workspace/workbench-plan/runs/step3-blocks.log
echo "=== step3-blocks start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat /workspace/workbench-plan/runs/prompt-step3-blocks.txt)" >> $L 2>&1
echo "=== step3-blocks exit $? $(date '+%F %T')" >> $L
