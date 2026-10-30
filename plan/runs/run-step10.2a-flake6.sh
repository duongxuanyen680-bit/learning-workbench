#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step10.2a-flake6.log
cd /workspace/workbench-wt/step10-review
echo "=== step10.2a-flake6 start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -r 01a17dc1-c8bc-7c71-b454-14009669da4b -p "$(cat $R/prompt-step10.2a-flake6.txt)" >> $L 2>&1
echo "=== step10.2a-flake6 exit $? $(date '+%F %T')" >> $L
