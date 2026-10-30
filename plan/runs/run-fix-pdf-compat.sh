#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/fix-pdf-compat.log
cd /workspace/workbench-wt/fix-pdf-compat
echo "=== fix-pdf-compat start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-fix-pdf-compat.txt)" >> $L 2>&1
echo "=== fix-pdf-compat exit $? $(date '+%F %T')" >> $L
