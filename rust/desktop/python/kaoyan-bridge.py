#!/usr/bin/env python3
"""舱 2 只读桥接：stdin 一行一个 JSON 请求，stdout 一行一个 JSON 响应。

只调用 dashboard_core 的 resolve_config 与 collect_data，从不调用会写 HTML 的 build_dashboard。
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))


def summarize(model: dict[str, Any], input_hash: str) -> dict[str, Any]:
    """与 dashboard.py inspect --format json 完全相同的摘要。"""
    return {
        "workspace": model["workspace_name"],
        "as_of": model["as_of"],
        "enabled_subjects": model["enabled_subjects"],
        "subject_status": model["subject_status"],
        "counts": {s: len(rows) for s, rows in model["tables"].items()},
        "weekly_sheets": len(model["weekly"]["sheets"]),
        "quality_warnings": model["quality_warnings"],
        "input_hash": input_hash,
    }


def handle(request: Any) -> dict[str, Any]:
    if not isinstance(request, dict):
        return {"ok": False, "error": "请求必须是 JSON 对象"}
    method = request.get("method")
    if method not in ("inspect", "model", "refresh"):
        return {"ok": False, "error": f"未知方法：{method!r}"}
    profile_path = request.get("profilePath")
    if not isinstance(profile_path, str) or not profile_path:
        return {"ok": False, "error": "缺少 profilePath"}
    known_hash = request.get("knownHash")
    known = known_hash if isinstance(known_hash, str) and known_hash != "" else None

    from dashboard_core.builder import collect_data
    from kaoyan_verify import describe, evidence, exam_scope, first_pass_causes, pending_repairs, verify_backup, vocab_history
    from dashboard_core.config import resolve_config

    try:
        now_arg = None
        if os.environ.get("WORKBENCH_ALLOW_TEST_CLOCK") == "1":
            test_date = os.environ.get("WORKBENCH_TEST_DATE", "")
            if re.fullmatch(r"\d{4}-\d{2}-\d{2}", test_date):
                now_arg = test_date
        original = Path(profile_path).read_bytes()
        cfg = resolve_config(config_path=profile_path, now_arg=now_arg)
        model, input_hash = collect_data(cfg)
        info = describe(cfg)
        if original != Path(profile_path).read_bytes():
            raise ValueError("配置已变化，请刷新")
        if request.get("backup"):
            verify_backup(cfg, model, request["backup"])
        proof = None
        if request.get("check"):
            check = request["check"]
            proof = evidence(cfg, check["action"], check["body"])
        unchanged = known is not None and known == input_hash
        if method != "inspect" and not unchanged:
            # 官方看板没有这几项，由工作台在同一次读取里补上。
            history = vocab_history(cfg, model)
            model["vocab_repairs"] = pending_repairs(model, history)
            causes = first_pass_causes(history)
            if causes:
                model["weaknesses"]["vocab"]["groups"].append(causes)
            model["exam_scope"] = exam_scope(cfg, model)
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    summary = summarize(model, input_hash)
    result = {"ok": True, "inspect": summary, "workspace": info, "evidence": proof}
    if method == "inspect":
        return result
    if unchanged:
        return {**result, "unchanged": True}
    return {**result, "unchanged": False, "model": model}


def main() -> int:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError as exc:
            response: dict[str, Any] = {"ok": False, "error": f"请求不是合法 JSON：{exc}"}
        else:
            response = handle(request)
            if isinstance(request, dict) and "id" in request:
                response["id"] = request["id"]
        try:
            text = json.dumps(response, ensure_ascii=False, allow_nan=False)
        except (TypeError, ValueError) as exc:
            text = json.dumps({"ok": False, "error": f"结果无法序列化：{exc}", "id": response.get("id")}, ensure_ascii=False)
        sys.stdout.write(text + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
