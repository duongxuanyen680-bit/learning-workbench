#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step7-ui.log
W=/workspace/workbench-wt/step7-ui
cd /workspace/workbench
git worktree add -b step7-ui $W step7 >> $L 2>&1 || { echo "=== worktree failed, abort $(date '+%F %T')" >> $L; exit 1; }
cd $W
npm ci >> $R/step7-ui-npmci.log 2>&1 || { echo "=== npm ci failed, abort $(date '+%F %T')" >> $L; exit 1; }
git diff --quiet || { echo "=== npm ci changed tracked files, abort $(date '+%F %T')" >> $L; exit 1; }
mkdir -p /workspace/workbench-plan/step7-ui-shots
echo "=== step7-ui start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step7-ui.txt)" >> $L 2>&1
echo "=== step7-ui exit $? $(date '+%F %T')" >> $L
