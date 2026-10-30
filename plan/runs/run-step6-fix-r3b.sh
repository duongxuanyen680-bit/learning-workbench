#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step6-fix-r3.log
cd /workspace/workbench-wt/step6-fix
echo "=== step6-fix-r3b start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -r 01a17192-c081-7850-9753-c74cf124c8f2 -p "$(cat $R/prompt-step6-fix-r3b.txt)" >> $L 2>&1
echo "=== step6-fix-r3b exit $? $(date '+%F %T')" >> $L
