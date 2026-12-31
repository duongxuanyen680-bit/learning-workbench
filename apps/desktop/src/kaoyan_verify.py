"""Read-only evidence from the resolved stores. Never perform a skill write here."""

import csv
import hashlib
import json
import platform
import runpy
import sys
from pathlib import Path

from dashboard_core.builder import BUILDER_VERSION, SKILL_ROOT, collect_data
from dashboard_core.config import EN_EXAM_ALIASES, MATH_EXAM_ALIASES, resolve_config
from dashboard_core.metrics import build_view_model

SCRIPTS = {
    "major": "kaoyan-major-recite/scripts/review.py",
    "math": "kaoyan-math-review/scripts/local_store.py",
    "politics": "kaoyan-politics/scripts/politics.py",
    "reading": "kaoyan-reading/scripts/stats.py",
    "vocab": "kaoyan-vocab/scripts/review.py",
    "weekly": "kaoyan-weekly-review/scripts/weekly_review.py",
}


def json_file(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     separators=(",", ":")).encode()).hexdigest()


def file_hash(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def paths(cfg):
    return {**{k: cfg["stores"][k] for k in cfg["enabled_subjects"]},
            "weekly": cfg["weekly_output_dir"]}


def describe(cfg):
    targets = {k: str(v) if v else "" for k, v in paths(cfg).items()}
    scripts = {}
    for key, name in SCRIPTS.items():
        script = SKILL_ROOT.parent / name
        if key in targets and script.is_file():
            scripts[key] = file_hash(script)
    info = {
        "profile": str(cfg["profile_path"]),
        "paths": targets,
        "python": sys.executable,
        "pythonVersion": platform.python_version(),
        "examDate": cfg["exam_profile"]["exam_date"],
        "builderVersion": BUILDER_VERSION,
        "scripts": scripts,
    }
    info["fingerprint"] = digest([info, str(SKILL_ROOT), file_hash(cfg["profile_path"])])
    return info


def inventory(root):
    """Compare the actual subject files, including ones omitted by the dashboard."""
    files = {}
    def visit(p):
        if p.is_symlink() or p.resolve() != p:
            raise ValueError("题库内含链接，改用独立的普通文件")
        if p.is_dir():
            for child in p.iterdir():
                visit(child)
        elif p.is_file() and p.stat().st_nlink == 1:
            files[str(p.relative_to(root))] = file_hash(p)
        else:
            raise ValueError("题库内含共享或特殊文件")
    if root and root.exists():
        visit(root)
    return files


def verify_backup(cfg, model, backup_path):
    backup = resolve_config(config_path=backup_path, now_arg=cfg["as_of_str"])
    root = backup["workspace_dir"]
    live = paths(cfg)
    # An external live store may be rebound inside the recovered copy.
    if any(p and (root.is_relative_to(p) or p.is_relative_to(root))
           for p in [cfg["workspace_dir"], *live.values()]):
        raise ValueError("选择与原题库和各科目录分开存放的题库备份")
    if backup["profile_path"].stat().st_nlink != 1:
        raise ValueError("题库备份的配置文件不能与其他文件共享")
    def settings(c):
        raw = json_file(c["profile_path"])
        raw.pop("paths", None)
        return raw
    if settings(cfg) != settings(backup):
        raise ValueError("题库备份的科目或配置与原题库不同")
    for key, copy in paths(backup).items():
        if not copy or not live[key] or not copy.is_relative_to(root):
            raise ValueError(f"{key} 未配置，或题库备份仍指向原路径，先在备份里重新绑定")
        if inventory(live[key]) != inventory(copy):
            raise ValueError(f"{key} 备份文件缺失或与原题库不一致")
    recovered, _ = collect_data(backup)
    if recovered["tables"] != model["tables"] or recovered["weekly"] != model["weekly"]:
        raise ValueError("题库备份读取后的题目或周练与原题库不同")


def rows(path):
    if not path.is_file():
        return []
    with path.open(encoding="utf-8-sig", newline="") as stream:
        return list(csv.DictReader(stream))


def readable_rows(path):
    """只用于展示。读不出的文件由看板给出质量提示，不让整个看板打不开。"""
    try:
        return rows(path)
    except (OSError, UnicodeDecodeError):
        return []


def one(records, **identity):
    found = [r for r in records if all(r.get(k) == v for k, v in identity.items())]
    return found[0] if len(found) == 1 else None


def helpers(subject):
    # Reuse official normalizers and validators without invoking main().
    script = SKILL_ROOT.parent / SCRIPTS[subject]
    if script.resolve() != script:
        raise ValueError("技能脚本路径异常")
    return runpy.run_path(str(script))


def vocab_history(cfg, model):
    """评分日志，单词和字段都按官方脚本归一。没有难词或没装难词技能时为空。"""
    script = SKILL_ROOT.parent / SCRIPTS["vocab"]
    logs = readable_rows(cfg["stores"]["vocab"] / "review_log.csv") if model["tables"].get("vocab") else []
    if not logs or not script.is_file() or script.resolve() != script:
        return []
    official = helpers("vocab")
    ids = {official["normalize_word"](item["title"]): item["id"] for item in model["tables"]["vocab"]}
    return [{**official["normalize_log_row"](raw), "id": ids[word]}
            for raw in logs if (word := official["normalize_word"](raw.get("word"))) in ids]


def first_pass_causes(history):
    """首轮没掌握时选的错因，每个词同一错因只算一次。官方看板只统计词卡自带的标签，不含这一项。"""
    causes = {}
    for log in history:
        if log["phase"] == "first" and log["result"] in ("uncertain", "missed"):
            for cause in filter(None, log["error_type"].split("|")):
                causes.setdefault(cause, {})[log["id"]] = True
    total = len({word for words in causes.values() for word in words})
    if not total:
        return None
    return {
        "title": "首轮错因",
        "note": f"共 {total} 个词首轮没掌握时选过错因（可多选）",
        "bars": [{"label": cause, "count": len(words), "denominator": total, "ratio": round(len(words) / total, 4),
                  "unit": "词", "members": list(words)}
                 for cause, words in sorted(causes.items(), key=lambda kv: (-len(kv[1]), kv[0]))],
    }


def pending_repairs(model, history):
    """首轮模糊或不会、同一会话还没回炉的词。以评分日志为准，切词和重启都不会丢。

    只看每个词最后一次首轮。到了下次复习日就该重新首轮，不再补上一轮的回炉。
    """
    latest, repaired = {}, set()
    for log in history:
        if log["phase"] == "first":
            latest[log["id"]] = log
        else:
            repaired.add((log["session_id"], log["id"]))
    found = []
    for item in model["tables"].get("vocab", []):
        log = latest.get(item["id"])
        if (not item["is_due"] and log and log["result"] in ("uncertain", "missed")
                and (log["session_id"], item["id"]) not in repaired):
            found.append({"id": item["id"], "session_id": log["session_id"], "date": log["timestamp"][:10]})
    return found


def exam_scope(cfg, model):
    """当前卷种的卡片、薄弱点和建议。沿用官方看板的统计，只换传入的题目。

    与周练的 filter_current_exam 一致，未标卷种的题不计入。库里没有其他卷种时返回 None。
    """
    profile = cfg["exam_profile"]
    targets = {"math": (profile.get("math"), MATH_EXAM_ALIASES), "reading": (profile.get("english"), EN_EXAM_ALIASES)}
    loaded, members, excluded = {}, {}, {}
    for subject, (target, aliases) in targets.items():
        items = model["tables"].get(subject)
        if not target or not items:
            continue
        def current(row):
            value = (row.get("exam") or "").strip()
            return aliases.get(value, value) == target
        kept = [row for row in items if current(row)]
        members[subject] = [row["id"] for row in kept]
        if len(kept) < len(items):
            excluded[subject] = len(items) - len(kept)
        if subject == "math":
            trend = next((t for t in model["trends"]["subjects"] if t["subject"] == "math"), {})
            meta = {"scores": [score for score in trend.get("scores", []) if current(score)]}
        else:
            meta = {
                "attempts_count": sum(current(row) for row in readable_rows(cfg["stores"]["reading"] / "attempts.csv")),
                # 新题型一处错位会带错几空，按 error_group 合成一个事件，与看板一致。
                "pending_events_count": len({
                    (r["year"], r["module"], r["unit"], r["variant"],
                     r["error_group"] if r["module"] == "新题型" and r["error_group"] else "item:" + r["item_no"])
                    for r in kept if r["needs_review"]}),
            }
        loaded[subject] = {"items": kept, "status": "ok", "warnings": [], "events": [], "meta": meta}
    if not excluded:
        return None
    view = build_view_model({**cfg, "enabled_subjects": list(loaded), "weekly_conflicts": []}, loaded,
                            {"status": "empty", "sheets": [], "cooldown": []})
    names = {"en1": "英语一", "en2": "英语二"}
    return {
        "exams": {s: names.get(targets[s][0], targets[s][0]) for s in loaded},
        "excluded": excluded,
        "members": members,
        "cards": view["cards"],
        "weaknesses": view["weaknesses"],
        "suggested": view["today"]["suggested"],
        "radar": view["today"]["radar"],
    }


def vocab_matches(root, records, counts):
    logs = rows(root / "review_log.csv")
    vocab = rows(root / "vocab.csv")
    normalize = helpers("vocab")["normalize_word"]
    for r in records:
        word = normalize(r["word"])
        phase = r.get("phase", "first")
        log = one((x for x in logs if normalize(x["word"]) == word),
                  session_id=r["session_id"].strip(), phase=phase)
        entry = one(x for x in vocab if normalize(x["word"]) == word)
        counts.append(int(entry.get("review_count") or 0) if entry else None)
        yield bool(log and entry and log["result"] == r["result"]
                   and log["quiz_type"] == r.get("quiz_type", "meaning")
                   and log["error_type"] == r.get("error_type", "")
                   and log["user_answer"] == r.get("answer", "")
                   and log["expected"] == (r.get("expected") or entry["meaning"])
                   and not (root / ".grade-pending").exists())


def vocab_entry_matches(root, records):
    """录入会与已有词条合并，只核对这次的内容都在，不要求原样相同。"""
    vocab = rows(root / "vocab.csv")
    official = helpers("vocab")
    normalize, split = official["normalize_word"], official["split_values"]
    for r in records:
        entry = one(x for x in vocab if normalize(x["word"]) == normalize(r["word"]))
        yield bool(entry and (root / "review_log.csv").is_file() and all(
            {v.lower() for v in split(r.get(field, ""), separators)}
            <= {v.lower() for v in split(entry[field], separators)}
            for field, separators in (("meaning", ";"), ("pos", "/;"), ("source", "|,;"))))


def major_matches(path, body):
    data = json_file(path)
    batch = body["batch_id"]
    request = {"op": "feedback", **{k: body[k] for k in ("batch_id", "date", "entries", "plan_id") if k in body}}
    for index, entry in enumerate(body["entries"]):
        event = one(data["events"], id=f"{batch}:{index}", qid=entry["id"],
                    date=body["date"], version=entry["expected_version"],
                    rating=entry["rating"], complete=entry["complete"],
                    issue=entry.get("issue", ""), raw=entry.get("raw", ""))
        yield bool(event and data.get("batches", {}).get(batch) == digest(request))


def politics_matches(root, records):
    questions = rows(root / "data/questions.csv")
    attempts = rows(root / "data/attempts.csv")
    normalize = helpers("politics")["normalize_record"]
    for raw in records:
        r = normalize(raw)
        attempt = one(attempts, attempt_id=r["attempt_id"])
        question = one(questions, question_id=r["question_id"])
        yield bool(question and attempt and all(attempt[k] == r[k] for k in (
            "question_id", "batch_id", "attempt_type", "timestamp", "my_answer",
            "correct_answer", "root_cause", "lesson", "performance", "evidence_paths")))


def math_matches(root, manifest):
    mod = helpers("math")
    snapshot = root / "记录快照.json"
    tables = json_file(snapshot)["tables"] if snapshot.is_file() else []
    items = [r for table in tables for r in table["rows"]]
    norm = mod["_norm_text"]
    def same(path, text):
        return path.is_file() and norm(path.read_text(encoding="utf-8-sig")) == norm(text)
    for op in manifest["operations"]:
        expected = op["expected"]
        body = str(expected.get("body") or "")
        if op["kind"] == "summary":
            key = str(op.get("key") or expected.get("page_id") or "summary").strip()
            yield same(root / "正文/报告" / mod["report_name"](key), body)
        elif op["kind"] in ("row", "transfer"):
            props = expected["properties"]
            key = mod["canon_ident"](op.get("stable_key") or mod["key"](props))
            matches = [r for r in items if mod["key"](r) == key]
            name = mod["body_name"](key)
            stem = mod["cell"](props.get("题干"))
            compare = mod["_norm_cmp_row"]
            yield (len(matches) == 1 and mod["_rows_equal"](compare(matches[0], key), compare(props, key))[0]
                   and same(root / "正文/错题" / name, body)
                   and (not stem or same(root / "正文/题干" / name, stem))
                   and not (root / ".manifest-pending.json").exists())
        else:
            raise ValueError("不支持核对该数学操作")


def weekly_pairs(root, day):
    validate = helpers("weekly")["validate_pair"]
    for path in root.glob(f"manifest-{day}*.json"):
        manifest = json_file(path)
        page = root / ("weekly-review-" + path.stem[len("manifest-"):] + ".md")
        if (page.is_file() and manifest.get("generated_date") == day
                and manifest.get("artifact_kind") == "build"
                and not validate(manifest, page.read_text(encoding="utf-8-sig"))):
            yield path.name


def evidence(cfg, action, body):
    stores = cfg["stores"]
    if action == "weekly-build":
        pairs = sorted(weekly_pairs(cfg["weekly_output_dir"], body.get("now", cfg["as_of_str"])))
        return {"matched": bool(pairs)}
    if action == "reading-redo":
        key = {k: str(body.get(k, "")) for k in ("year", "module", "unit", "variant", "item")}
        if "exam" in body:
            key["exam"] = body["exam"]
        row = one(rows(stores["reading"] / "errors.csv"), **key)
        return {"matched": bool(row and row["redo_status"] == body["status"]), "missing": row is None}
    if action == "major-feedback":
        matched = list(major_matches(stores["major"], body))
    elif action == "vocab-grade":
        counts = []
        matched = list(vocab_matches(stores["vocab"], body["records"], counts))
        return {"matched": bool(matched) and all(matched), "counts": counts}
    elif action == "vocab-upsert":
        matched = list(vocab_entry_matches(stores["vocab"], body["records"]))
    elif action == "politics-upsert":
        matched = list(politics_matches(stores["politics"], body["records"]))
    elif action == "math-manifest":
        matched = list(math_matches(stores["math"], body["manifest"]))
    else:
        raise ValueError("未知核对操作")
    return {"matched": bool(matched) and all(matched)}
