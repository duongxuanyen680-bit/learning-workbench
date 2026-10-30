#!/bin/bash
# 停机分类器 v2 反例集。只读旧日志；合成用例只在 /tmp 生成事件文件。全分对打印 CASES OK。
R=/workspace/workbench-plan/runs; C=$R/classify-2v2.py; T=$(mktemp -d); ok=1
chk(){ v=$(echo "$2" | python3 -c 'import sys,json;print(",".join(json.loads(l)["verdict"] for l in sys.stdin if l.strip()))'); [ "$v" = "$3" ] && echo "PASS $1 -> $v" || { echo "FAIL $1 -> $v (want $3)"; ok=0; }; echo "$2" | sed 's/^/    /'; }
chk "A :367 旧日志缺起止" "$(python3 $C $R/accept-10-2c-2-test3.log $R/accept-10-2c-2-clock.log --worker-dir $R/accept-10-2c-2-worker/run3)" 待查
chk "C1 2r library-files:239" "$(python3 $C $R/accept-10-2c-2r-test1.log $R/accept-10-2c-2r-clock.log --worker-dir $R/accept-10-2c-2r-worker/run1)" 待查
chk "C2 2r database-table:325" "$(python3 $C $R/accept-10-2c-2r-test2.log $R/accept-10-2c-2r-clock.log --worker-dir $R/accept-10-2c-2r-worker/run2)" 待查
# 合成：把 :367 的判超时时刻放到指定单调时间（测得），复用真实 TAP 块和真实时钟日志
syn(){ mkdir -p $T/$1; python3 - "$2" > $T/$1/library-files.test.mjs.events.jsonl <<'P'
import sys,json; m=float(sys.argv[1])
for ev,d in (("START",-60),("FAIL",0),("END",0.3)): print(json.dumps(dict(wall=0,mono=m+d,file="test/library-files.test.mjs",ev=ev,name="搜索换了关键字后，回车不会打开上一批结果")))
P
python3 $C $R/accept-10-2c-2-test3.log $R/accept-10-2c-2-clock.log --events $T/$1; }
mono(){ grep -F "$1" $R/accept-10-2c-2-clock.log | head -1 | grep -oP 'mono=\K[\d.]+'; }
E1=$(mono '20:04:00.'); E0=$(mono '19:56:32.')
chk "B 19:56:45 缺口(墙上435/单调11.6)，判超时在恢复后0.5s" "$(syn b $(python3 -c "print($E1+0.5)"))" 真失败
chk "B' 正对照：59s 单调缺口恢复后0.5s" "$(syn bp $(python3 -c "print($E0+0.5)"))" 停机受害
chk "B'' 59s 缺口恢复后 20s 才超时" "$(syn bq $(python3 -c "print($E0+20)"))" 真失败
chk "B''' 测得时刻超出时钟覆盖" "$(syn br 1)" 待查
# D 2v run2 table-scroll:235（location 被 test-mono-2v.cjs 改写，须从栈取 test/ 位置对上事件）
chk "D 2v table-scroll:235 缺口33s后0.03s判超时" "$(python3 $C $R/archive-2v-r1/accept-10-2c-2v-test2.log $R/archive-2v-r1/accept-10-2c-2v-clock.log --events $R/archive-2v-r1/accept-10-2c-2v-events/run2)" 停机受害
# D' 同一失败块，把判超时挪到缺口结束后 3s（>2s）→ 真失败
mkdir -p $T/d; sed 's/"mono":53572.639962354,\("file":"test\/table-scroll.test.mjs","ev":"FAIL"\)/"mono":53575.62,\1/' $R/archive-2v-r1/accept-10-2c-2v-events/run2/table-scroll.test.mjs.events.jsonl > $T/d/table-scroll.test.mjs.events.jsonl
chk "D' 同块判超时挪到缺口后3s" "$(python3 $C $R/archive-2v-r1/accept-10-2c-2v-test2.log $R/archive-2v-r1/accept-10-2c-2v-clock.log --events $T/d)" 真失败
rm -rf $T; [ $ok = 1 ] && echo "CASES OK" || echo "CASES FAIL"
