Muse 第5轮回复 ts 1793173036.702199（15:37 台北）
对齐基本无漏，补三条清单级小点：
1. ⑤ 补改名撞名测试：改名到同用户另一已存在科目名 → 409（name_key UNIQUE 映射，同批更新 name_key）。
2. ⑧ 错误提示是四个错误码：goal_incomplete、goal_date_invalid、name_invalid_chars、name_too_long。
3. ⑨ 删除对话框点名：有行、0 条两套对话框文案 + movedCount=0 删后提示（非对话框）。
A：删 DELETE /api/settings/goal，DELETE 测试按路由框架取 405 或 404 之一写进报告且数据不变。
