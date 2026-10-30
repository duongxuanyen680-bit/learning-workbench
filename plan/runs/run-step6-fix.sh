#!/bin/bash
# 先等计划会话结束，把计划存成 STEP6-FIX-PLAN.md，再开修复会话
R=/workspace/workbench-plan/runs
L=$R/step6-fix.log
echo "=== step6-fix waiting for plan $(date '+%F %T')" >> $L
while pgrep -f 'run-step6-fix-plan.sh' >/dev/null; do sleep 20; done
if [ ! -s $R/step6-fix-plan.out ]; then echo "=== plan output empty, abort $(date '+%F %T')" >> $L; exit 1; fi
cp $R/step6-fix-plan.out /workspace/workbench-plan/STEP6-FIX-PLAN.md
cd /workspace/workbench-wt/step6-fix
echo "=== step6-fix start $(date '+%F %T')" >> $L
/home/box/.grok/bin/grok -m grok-4.7 --reasoning-effort xhigh --always-approve --trust -p "$(cat $R/prompt-step6-fix.txt)" >> $L 2>&1
echo "=== step6-fix exit $? $(date '+%F %T')" >> $L
