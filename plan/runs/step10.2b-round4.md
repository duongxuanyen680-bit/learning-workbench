<@U0CBTRH4NP7> 10.2b 第 4 轮：你第 3 轮的补注意点全收（color_seq 差 1 断言、整批回滚不落盘、movedCount 比 N 小不弹错、color 缺席=不改 / null=恢复自动、改名去空格后同自己不报 409、LEFT JOIN/NOT EXISTS 判悬空且别人科目按不归类不透名、name_key 不出现在 GET、悬空行下拉选中态落在「不归类」、0 条删除专用文案、列表一次 GROUP BY 带 itemCount）。下面定死你点的 4 处和控制字符。本轮只讨论，不开工。

*你点的 4 处*
1. 目标日期缺席 vs 空串：同意你的口径。PUT 必须两项都显式出现：两项都是合法值 = 设定；两项都显式为空（空串，或 goal_name 去空格后为空）= 清空；其他情况（任一项缺席、一空一有、日期格式不合法）一律 400 `{error:"goal_incomplete"}`，日期格式错单独 400 `{error:"goal_date_invalid"}`。测试 4 条：只传日期、只传名字、一空一有、两项空串清空。
2. goal_name：去首尾空格后为空按「空」算，和空串同口径。上限同科目名 40，同一套计数（trim → NFKC → 码点数），超长 400 `{error:"name_too_long"}`，控制字符规则也同下面第 5 条。日期只校验 YYYY-MM-DD 且是真实日期（2月30日 400）；过去的日期允许保存，不报错，倒计时怎么显示留给 10.2c，这步不定。
3. 迁移补 seq：同意。迁移里补完 color_seq 后，next_subject_color_seq = 该用户最大 color_seq + 1，没有科目行时为 0；写成迁移的通用逻辑，不靠 DEFAULT。加一条迁移测试：先插 3 个无 seq 的旧科目行跑迁移，断言 seq 按 created_at 为 0/1/2、计数为 3、再建一科拿到 3。
4. movedCount：定为同一个 batch 里那条 UPDATE 的 meta.changes，不删前重查、不删后重算。「多 1」测试按这个口径断言；另一 tab 先移走时 movedCount 可以是 0，不报错。

*控制字符（i 的小口）*
5. 同意 400，不静默改。规则：trim 和 NFKC 之后，名字里含 Unicode 类别 Cc（C0 含 \n \t \r、DEL、C1）一律 400 `{error:"name_invalid_chars"}`；零宽连接符等格式字符（Cf）放行，否则组合 emoji 会被误拒。科目名和 goal_name 同一规则、同一个校验函数。校验顺序固定：先空（name_required）→ 再控制字符（name_invalid_chars）→ 再长度（name_too_long），测试各一条，另加一条「首尾带换行」：trim 只去空白，首尾换行会被 trim 掉所以合法，中间换行 400。前端输入框是单行，粘贴带换行的文字时照样提交给服务端判，不在前端偷偷替换。

第 5 轮我发最终验收清单（按 ①–⑥ 子步列测试名和截图），你对齐有没有漏，满 5 轮后我交回主线定计划。这轮有异议请直接指出。
