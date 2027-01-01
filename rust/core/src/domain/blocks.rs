//! 内容块的保存请求：解析一批改动，再对照页面现状排出要写的内容。

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::error::{AppError, Result, invalid, refusals};
use crate::js::{self, Object, Value};
use crate::text_enum;

use super::files::file_block_props;
use super::ids::{parse_row_id, row_id};
use super::sort_key::is_sort_key;
use super::values::{MAX_RECORD_JSON_BYTES, read_record};

text_enum!(BlockType {
    Paragraph = "paragraph",
    Heading = "heading",
    BulletListItem = "bulletListItem",
    NumberedListItem = "numberedListItem",
    CheckListItem = "checkListItem",
    ToggleListItem = "toggleListItem",
    Quote = "quote",
    CodeBlock = "codeBlock",
    Table = "table",
    Divider = "divider",
    Callout = "callout",
    MathBlock = "mathBlock",
    ImageBlock = "imageBlock",
    FileBlock = "fileBlock",
    PdfBlock = "pdfBlock",
    DatabaseBlock = "databaseBlock",
    ColumnList = "columnList",
    Column = "column",
});

impl BlockType {
    /// 引用一个附件的块。
    pub fn holds_file(self) -> bool {
        matches!(self, Self::ImageBlock | Self::FileBlock | Self::PdfBlock)
    }
}

const MAX_BLOCK_OPS: usize = 50;
/// 整页原子保存的上限。
const MAX_ATOMIC_BLOCK_OPS: usize = 2_000;
const MAX_JSON_DEPTH: usize = 32;

#[derive(Debug)]
pub struct BlockUpsert {
    pub id: String,
    pub parent_block_id: Option<String>,
    pub sort_key: String,
    pub kind: BlockType,
    pub props: Object,
    pub content: Value,
    /// 写进数据库的 `{props, content}`。
    pub content_json: String,
    pub base_version: Option<i64>,
}

#[derive(Debug)]
pub struct BlockDelete {
    pub id: String,
    pub base_version: i64,
}

#[derive(Debug)]
pub struct BlockDiff {
    pub upserts: Vec<BlockUpsert>,
    pub deletes: Vec<BlockDelete>,
}

impl BlockDiff {
    /// 这一批改动涉及的编号。
    pub fn ids(&self) -> impl Iterator<Item = &str> {
        self.upserts.iter().map(|item| item.id.as_str()).chain(self.deletes.iter().map(|item| item.id.as_str()))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageBlock {
    pub id: String,
    pub parent_block_id: Option<String>,
    pub sort_key: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub props: Object,
    pub content: Value,
    pub version: i64,
    pub updated_at: String,
}

/// 页面里一个已经存过的块，回收站里的也算。
#[derive(Debug)]
pub struct BlockSnapshot {
    pub id: String,
    pub parent_block_id: Option<String>,
    pub kind: String,
    pub version: i64,
    pub deleted: bool,
}

#[derive(Debug)]
pub struct PlannedUpsert {
    pub block: BlockUpsert,
    /// 新块没有旧版本。
    pub previous_version: Option<i64>,
    /// 从回收站里拿回来。
    pub restore: bool,
}

impl PlannedUpsert {
    pub fn version(&self) -> i64 {
        self.previous_version.map_or(1, |version| version + 1)
    }
}

#[derive(Debug)]
pub struct PlannedDelete {
    pub id: String,
    pub base_version: i64,
    /// 同一批里删掉的最上层祖先。回收站里一批删除是一项。
    pub trashed_root: String,
}

#[derive(Debug)]
pub struct BlockPlan {
    pub upserts: Vec<PlannedUpsert>,
    pub deletes: Vec<PlannedDelete>,
}

fn assert_json_depth(value: &Value, depth: usize) -> Result<()> {
    if depth > MAX_JSON_DEPTH {
        return invalid("Block content must be JSON");
    }
    match value {
        Value::Array(items) => items.iter().try_for_each(|item| assert_json_depth(item, depth + 1)),
        Value::Object(object) => object.values().try_for_each(|item| assert_json_depth(item, depth + 1)),
        _ => Ok(()),
    }
}

fn stored_block_json(props: &Object, content: &Value) -> Result<String> {
    #[derive(Serialize)]
    struct Stored<'a> {
        props: &'a Object,
        content: &'a Value,
    }
    props.values().try_for_each(|item| assert_json_depth(item, 2))?;
    assert_json_depth(content, 1)?;
    let text = js::to_json(&Stored { props, content });
    if text.len() > MAX_RECORD_JSON_BYTES {
        return invalid(refusals::BLOCK_TOO_LARGE);
    }
    Ok(text)
}

fn parse_version(value: Option<&Value>) -> Result<i64> {
    match value.and_then(Value::as_f64).and_then(js::safe_integer) {
        Some(version) if version >= 0 => Ok(version),
        _ => invalid("Invalid baseVersion"),
    }
}

fn parse_upsert(value: &Value) -> Result<BlockUpsert> {
    let body = read_record(value, "Invalid block")?;
    let id = parse_row_id(body.get("id"))?;
    let parent_block_id = match body.get("parentBlockId") {
        None => return invalid("parentBlockId is required"),
        Some(Value::Null) => None,
        parent => Some(parse_row_id(parent)?),
    };
    let Some(sort_key) = body.get("sortKey").and_then(Value::as_str).filter(|key| is_sort_key(key)) else {
        return invalid("Invalid sort key");
    };
    let Some(kind) = body.get("type").and_then(Value::as_str).and_then(BlockType::parse) else {
        return invalid("Invalid block type");
    };
    let Some(raw_props) = body.get("props").and_then(Value::as_object) else {
        return invalid("Props must be an object");
    };
    let Some(raw_content) = body.get("content") else {
        return invalid("Block content must be JSON");
    };
    // 引用别处数据的块和分栏只保留认识的属性，没有正文。
    let (props, content) = match kind {
        kind if kind.holds_file() => {
            let file = file_block_props(raw_props, Some(raw_content))?;
            let props = [("fileId", file.file_id), ("name", file.name), ("contentType", file.content_type)];
            (props.into_iter().collect(), Value::Null)
        }
        BlockType::DatabaseBlock => {
            let database = raw_props.get("databaseId").and_then(Value::as_str);
            let (true, 1, Some(database)) = (raw_content.is_null(), raw_props.len(), database) else {
                return invalid("Database block is not allowed");
            };
            ([("databaseId", row_id(database)?)].into_iter().collect(), Value::Null)
        }
        BlockType::ColumnList | BlockType::Column => {
            if !raw_content.is_null() || !raw_props.is_empty() {
                return invalid(refusals::COLUMN_LAYOUT);
            }
            (Object::new(), Value::Null)
        }
        _ => (raw_props.clone(), raw_content.clone()),
    };
    let base_version = match body.get("baseVersion") {
        None => return invalid("Invalid baseVersion"),
        Some(Value::Null) => None,
        version => Some(parse_version(version)?),
    };
    let content_json = stored_block_json(&props, &content)?;
    Ok(BlockUpsert {
        id: id.to_owned(),
        parent_block_id: parent_block_id.map(str::to_owned),
        sort_key: sort_key.to_owned(),
        kind,
        props,
        content,
        content_json,
        base_version,
    })
}

fn parse_delete(value: &Value) -> Result<BlockDelete> {
    let body = read_record(value, "Invalid block")?;
    let id = parse_row_id(body.get("id"))?.to_owned();
    Ok(BlockDelete { id, base_version: parse_version(body.get("baseVersion"))? })
}

pub fn parse_block_diff(value: &Value, atomic: bool) -> Result<BlockDiff> {
    let missing = "Block diff must include upserts and deletes";
    let body = read_record(value, missing)?;
    let list = |key| body.get(key).and_then(Value::as_array);
    let (Some(upserts), Some(deletes)) = (list("upserts"), list("deletes")) else {
        return invalid(missing);
    };
    let count = upserts.len() + deletes.len();
    if count == 0 {
        return invalid("Block diff is empty");
    }
    let limit = if atomic { MAX_ATOMIC_BLOCK_OPS } else { MAX_BLOCK_OPS };
    if count > limit {
        return invalid(format!("Block diff has more than {limit} operations"));
    }
    let diff = BlockDiff {
        upserts: upserts.iter().map(parse_upsert).collect::<Result<_>>()?,
        deletes: deletes.iter().map(parse_delete).collect::<Result<_>>()?,
    };
    let mut seen = HashSet::new();
    if !diff.ids().all(|id| seen.insert(id)) {
        return invalid("Duplicate block id");
    }
    Ok(diff)
}

/// 内容里提到的页面，按出现次序，不重复。
pub fn mention_page_ids(value: &Value) -> Vec<&str> {
    fn visit<'a>(node: &'a Value, seen: &mut HashSet<&'a str>, found: &mut Vec<&'a str>) {
        match node {
            Value::Array(items) => items.iter().for_each(|item| visit(item, seen, found)),
            Value::Object(record) => {
                if record.get("type").and_then(Value::as_str) == Some("pageMention")
                    && let Some(page) = record.get("props").and_then(|props| props.get("pageId")).and_then(Value::as_str)
                    && !page.is_empty()
                    && seen.insert(page)
                {
                    found.push(page);
                }
                record.values().for_each(|child| visit(child, seen, found));
            }
            _ => {}
        }
    }
    let mut found = Vec::new();
    visit(value, &mut HashSet::new(), &mut found);
    found
}

/// 拆开存下的 `{props, content}`。早先的数据只有正文。
pub fn read_block_content(value: Value) -> (Object, Value) {
    if let Value::Object(mut record) = value {
        if record.has("content")
            && matches!(record.get("props"), Some(Value::Object(_)))
            && let (Some(Value::Object(props)), Some(content)) = (record.remove("props"), record.remove("content"))
        {
            return (props, content);
        }
        return (Object::new(), Value::Object(record));
    }
    (Object::new(), value)
}

fn trash_root_of<'a>(id: &'a str, parents: &HashMap<&str, Option<&'a str>>, deleted: &HashSet<&str>) -> &'a str {
    let mut seen = HashSet::from([id]);
    let mut root = id;
    while let Some(parent) = parents.get(root).copied().flatten()
        && deleted.contains(parent)
        && seen.insert(parent)
    {
        root = parent;
    }
    root
}

/// 顺着上级往上走会不会绕回自己。
fn has_parent_cycle(parents: &HashMap<&str, Option<&str>>) -> bool {
    let mut cleared = HashSet::new();
    parents.keys().any(|&start| {
        let mut path = HashSet::new();
        let mut next = Some(start);
        while let Some(id) = next.filter(|id| !cleared.contains(id)) {
            if !path.insert(id) {
                return true;
            }
            next = parents.get(id).copied().flatten();
        }
        cleared.extend(path);
        false
    })
}

/// 分栏只能是 `columnList` 下两到三个 `column`，且分栏里不能再分栏。调用前已经确认没有环。
fn assert_column_tree(parents: &HashMap<&str, Option<&str>>, kinds: &HashMap<&str, &str>) -> Result<()> {
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for (&id, &parent) in parents {
        if let Some(parent) = parent {
            children.entry(parent).or_default().push(id);
        }
    }
    let is = |id: &str, kind: BlockType| kinds.get(id) == Some(&kind.as_str());
    for (&id, &parent) in parents {
        let allowed = if is(id, BlockType::Column) {
            parent.is_some_and(|parent| is(parent, BlockType::ColumnList))
        } else if is(id, BlockType::ColumnList) {
            let columns = children.get(id).map_or(&[][..], Vec::as_slice);
            let mut ancestors = std::iter::successors(parent, |id| parents.get(id).copied().flatten());
            (2..=3).contains(&columns.len())
                && columns.iter().all(|column| is(column, BlockType::Column))
                && !ancestors.any(|ancestor| is(ancestor, BlockType::Column))
        } else {
            true
        };
        if !allowed {
            return invalid(refusals::COLUMN_LAYOUT);
        }
    }
    Ok(())
}

fn conflict() -> AppError {
    AppError::conflict("Block version conflict")
}

/// 对照页面现状排出改动。改到别的页面的块，或删除页面上没有的块时为 None。
pub fn plan_block_diff(existing: &[BlockSnapshot], foreign: &HashSet<String>, diff: BlockDiff) -> Result<Option<BlockPlan>> {
    let current: HashMap<&str, &BlockSnapshot> = existing.iter().map(|row| (row.id.as_str(), row)).collect();
    if diff.ids().any(|id| foreign.contains(id)) || diff.deletes.iter().any(|item| !current.contains_key(item.id.as_str())) {
        return Ok(None);
    }
    let stale = |item: &BlockDelete| current.get(item.id.as_str()).is_none_or(|row| row.deleted || row.version != item.base_version);
    if diff.deletes.iter().any(stale) {
        return Err(conflict());
    }
    let upserts = diff
        .upserts
        .into_iter()
        .map(|block| {
            let row = current.get(block.id.as_str());
            let restore = row.is_some_and(|row| row.deleted);
            // 回收站里的块当作新块提交，版本接着往下数。
            let expected = row.filter(|row| !row.deleted).map(|row| row.version);
            if block.base_version != expected {
                return Err(conflict());
            }
            Ok(PlannedUpsert { previous_version: row.map(|row| row.version), restore, block })
        })
        .collect::<Result<Vec<_>>>()?;

    let mut parents = HashMap::new();
    let mut kinds = HashMap::new();
    for row in existing.iter().filter(|row| !row.deleted) {
        parents.insert(row.id.as_str(), row.parent_block_id.as_deref());
        kinds.insert(row.id.as_str(), row.kind.as_str());
    }
    for item in &diff.deletes {
        parents.remove(item.id.as_str());
        kinds.remove(item.id.as_str());
    }
    for PlannedUpsert { block, .. } in &upserts {
        parents.insert(block.id.as_str(), block.parent_block_id.as_deref());
        kinds.insert(block.id.as_str(), block.kind.as_str());
    }
    if parents.values().flatten().any(|parent| !parents.contains_key(parent)) {
        return invalid("Parent block is missing");
    }
    if has_parent_cycle(&parents) {
        return Err(AppError::conflict("Block parent cycle"));
    }
    assert_column_tree(&parents, &kinds)?;

    let deleted: HashSet<&str> = diff.deletes.iter().map(|item| item.id.as_str()).collect();
    let stored_parents = existing.iter().map(|row| (row.id.as_str(), row.parent_block_id.as_deref())).collect();
    let deletes = diff
        .deletes
        .iter()
        .map(|item| PlannedDelete {
            id: item.id.clone(),
            base_version: item.base_version,
            trashed_root: trash_root_of(&item.id, &stored_parents, &deleted).to_owned(),
        })
        .collect();
    Ok(Some(BlockPlan { upserts, deletes }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cases(group: &str) -> Vec<Value> {
        let all = js::parse_json(include_str!("blocks_cases.json")).unwrap();
        all.get(group).and_then(Value::as_array).unwrap().to_vec()
    }

    fn list<'a>(case: &'a Value, key: &str) -> &'a [Value] {
        case.get(key).and_then(Value::as_array).unwrap()
    }

    fn object<const N: usize>(fields: [(&str, Value); N]) -> Value {
        Value::Object(fields.into_iter().collect())
    }

    fn number(value: i64) -> Value {
        Value::Number(value as f64)
    }

    fn refusal(error: AppError) -> Value {
        let kind = if matches!(error, AppError::Conflict(_)) { "conflict" } else { "invalid" };
        Value::from(format!("{kind}:{error}"))
    }

    fn parsed(diff: BlockDiff) -> Value {
        let upserts = diff.upserts.into_iter().map(|block| {
            object([
                ("id", block.id.into()),
                ("parentBlockId", block.parent_block_id.into()),
                ("sortKey", block.sort_key.into()),
                ("type", block.kind.as_str().into()),
                ("props", block.props.into()),
                ("content", block.content),
                ("contentJson", block.content_json.into()),
                ("baseVersion", block.base_version.map(number).into()),
            ])
        });
        let deletes = diff.deletes.into_iter().map(|item| object([("id", item.id.into()), ("baseVersion", number(item.base_version))]));
        object([("upserts", Value::Array(upserts.collect())), ("deletes", Value::Array(deletes.collect()))])
    }

    fn planned(plan: BlockPlan) -> Value {
        let upserts = plan.upserts.into_iter().map(|item| {
            let version = number(item.version());
            object([
                ("id", item.block.id.into()),
                ("previousVersion", item.previous_version.map(number).into()),
                ("version", version),
                ("restore", item.restore.into()),
            ])
        });
        let deletes = plan.deletes.into_iter().map(|item| {
            object([("id", item.id.into()), ("baseVersion", number(item.base_version)), ("trashedRoot", item.trashed_root.into())])
        });
        object([("upserts", Value::Array(upserts.collect())), ("deletes", Value::Array(deletes.collect()))])
    }

    #[test]
    fn parsing_matches() {
        for case in cases("parse") {
            let atomic = case.get("atomic").and_then(Value::as_bool).unwrap();
            let found = parse_block_diff(case.get("body").unwrap(), atomic).map_or_else(refusal, parsed);
            assert_eq!(js::to_json(&found), js::to_json(case.get("result").unwrap()), "{case:?}");
        }
        for case in cases("content") {
            let stored = case.get("stored").unwrap();
            let mentions: Vec<Value> = mention_page_ids(stored).into_iter().map(Value::from).collect();
            assert_eq!(Value::Array(mentions), *case.get("mentions").unwrap(), "{case:?}");
            let (props, content) = read_block_content(stored.clone());
            let found = object([("props", props.into()), ("content", content)]);
            assert_eq!(js::to_json(&found), js::to_json(case.get("read").unwrap()), "{case:?}");
        }
    }

    #[test]
    fn planning_matches() {
        for case in cases("plan") {
            let text = |row: &Value, key: &str| row.get(key).and_then(Value::as_str).map(str::to_owned);
            let existing: Vec<BlockSnapshot> = list(&case, "existing")
                .iter()
                .map(|row| BlockSnapshot {
                    id: text(row, "id").unwrap(),
                    parent_block_id: text(row, "parentBlockId"),
                    kind: text(row, "type").unwrap(),
                    version: row.get("version").and_then(Value::as_f64).unwrap() as i64,
                    deleted: row.get("deleted").and_then(Value::as_bool).unwrap(),
                })
                .collect();
            let foreign = list(&case, "foreign").iter().map(|id| id.as_str().unwrap().to_owned()).collect();
            let diff = parse_block_diff(case.get("diff").unwrap(), true).unwrap();
            let found = match plan_block_diff(&existing, &foreign, diff) {
                Ok(plan) => plan.map_or(Value::Null, planned),
                Err(error) => refusal(error),
            };
            assert_eq!(found, *case.get("result").unwrap(), "{case:?}");
        }
    }

    #[test]
    fn size_and_count_limits() {
        let upsert = |id: usize, text: usize| {
            let text = Value::from("x".repeat(text));
            object([
                ("id", format!("b{id}").into()),
                ("parentBlockId", Value::Null),
                ("sortKey", "a0".into()),
                ("type", "paragraph".into()),
                ("props", Object::new().into()),
                ("content", text),
                ("baseVersion", Value::Null),
            ])
        };
        let diff = |upserts: Vec<Value>| object([("upserts", upserts.into()), ("deletes", Vec::<Value>::new().into())]);
        let refused = |value: &Value, atomic| parse_block_diff(value, atomic).err().map(|error| error.to_string());
        let overhead = r#"{"props":{},"content":""}"#.len();
        assert_eq!(refused(&diff(vec![upsert(0, MAX_RECORD_JSON_BYTES - overhead)]), false), None);
        assert_eq!(
            refused(&diff(vec![upsert(0, MAX_RECORD_JSON_BYTES - overhead + 1)]), false).as_deref(),
            Some(refusals::BLOCK_TOO_LARGE)
        );
        let many = |count| diff((0..count).map(|id| upsert(id, 1)).collect());
        assert_eq!(refused(&many(2_000), true), None);
        assert_eq!(refused(&many(2_001), true).as_deref(), Some("Block diff has more than 2000 operations"));
        assert_eq!(refused(&many(51), false).as_deref(), Some("Block diff has more than 50 operations"));
    }
}
