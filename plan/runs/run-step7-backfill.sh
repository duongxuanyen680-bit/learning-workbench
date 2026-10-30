#!/bin/bash
R=/workspace/workbench-plan/runs
L=$R/step7-backfill.log
W=/workspace/workbench-wt/step7-backfill
cd /workspace/workbench
git worktree add -b step7-backfill $W step7 >> $L 2>&1 || { echo "=== worktree failed, abort $(date '+%F %T')" >> $L; exit 1; }
cd $W
npm ci >> $R/step7-backfill-npmci.log 2>&1 || { echo "=== npm ci failed, abort $(date '+%F %T')" >> $L; exit 1; }
git diff --quiet || { echo "=== npm ci changed tracked files, abort $(date '+%F %T')" >> $L; exit 1; }
echo "=== step7-backfill start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step7-backfill.txt)" >> $L 2>&1
echo "=== step7-backfill exit $? $(date '+%F %T')" >> $L
