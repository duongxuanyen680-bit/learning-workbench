#!/bin/bash
# 等计划会话结束，存 STEP7-STEPS.md，建 step7 分支/worktree，开 7.1
R=/workspace/workbench-plan/runs
L=$R/step7-data.log
W=/workspace/workbench-wt/step7-data
echo "=== step7-data waiting for plan $(date '+%F %T')" >> $L
while pgrep -f 'run-step7-plan.sh' >/dev/null; do sleep 20; done
if [ ! -s $R/step7-plan.out ]; then echo "=== plan output empty, abort $(date '+%F %T')" >> $L; exit 1; fi
cp $R/step7-plan.out /workspace/workbench-plan/STEP7-STEPS.md
cd /workspace/workbench
git worktree add -b step7 $W master >> $L 2>&1 || { echo "=== worktree failed, abort $(date '+%F %T')" >> $L; exit 1; }
cd $W
npm ci >> $R/step7-data-npmci.log 2>&1 || { echo "=== npm ci failed, abort $(date '+%F %T')" >> $L; exit 1; }
git diff --quiet || { echo "=== npm ci changed tracked files, abort $(date '+%F %T')" >> $L; exit 1; }
echo "=== step7-data start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust --background-wait-timeout 3600 -p "$(cat $R/prompt-step7-data.txt)" >> $L 2>&1
echo "=== step7-data exit $? $(date '+%F %T')" >> $L
