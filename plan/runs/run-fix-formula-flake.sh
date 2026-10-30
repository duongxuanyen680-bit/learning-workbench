#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/fix-formula-flake.log
cd /workspace/workbench-wt/fix-formula-flake
echo "=== fix-formula-flake start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-fix-formula-flake.txt)" >> $L 2>&1
echo "=== fix-formula-flake exit $? $(date '+%F %T')" >> $L
