#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/fix-workerd-hang.log
cd /workspace/workbench-wt/fix-workerd-hang
echo "=== fix-workerd-hang start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-fix-workerd-hang.txt)" >> $L 2>&1
echo "=== fix-workerd-hang exit $? $(date '+%F %T')" >> $L
