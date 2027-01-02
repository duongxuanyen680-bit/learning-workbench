use super::blocks::{StoredBlock, copied_block_statements, index_written_page, live_blocks};
use super::db::{Row, Statement, marks};
use super::pages::{LIVE_COLUMNS, get_page, live_page, tail_key};
use super::{BIND_CHUNK, User, insert_once};
use crate::binds;
use crate::dal::db::Bind;
use crate::domain::block_tree::{BlockTree, PlacedBlock, place_blocks, siblings_of};
use crate::domain::blocks::read_block_content;
use crate::domain::files::file_block_type_of;
use crate::domain::markdown::{MarkdownImport, markdown_to_page, page_to_markdown};
use crate::domain::pages::LivePage;
use crate::domain::values::MAX_RECORD_JSON_BYTES;
use crate::error::{Result, invalid, refusals};
use crate::js::{self, Object, Value};
use std::collections::{BTreeSet, HashMap, HashSet};

pub struct PageMarkdown {
    pub markdown: String,
    pub filename: String,
}

pub fn page_markdown(user: &User, page_id: &str) -> Result<Option<PageMarkdown>> {
    let Some(page) = get_page(user, page_id)? else { return Ok(None) };
    let blocks: Vec<_> = live_blocks(user, page_id)?.into_iter().map(placed_block).collect();
    Ok(Some(PageMarkdown { markdown: page_to_markdown(&page.title, &blocks), filename: page.title }))
}

fn placed_block(block: StoredBlock) -> PlacedBlock {
    let (props, content) = read_block_content(js::parse_json(&block.content_json).unwrap_or(Value::Null));
    PlacedBlock { id: block.id, parent_block_id: block.parent_block_id, sort_key: block.sort_key, kind: block.kind, props, content }
}

/// 从 Markdown 新建页面。上级页面不存在时为 None。
pub fn import_markdown(user: &User, input: &MarkdownImport, create_key: Option<&str>) -> Result<Option<LivePage>> {
    let (title, mut blocks) = markdown_to_page(&input.markdown)?;
    resolve_references(user, &mut blocks)?;
    let parent = input.parent_id.as_deref();
    let create_key = create_key.map(|key| format!("md:{key}"));
    let replay = create_key.as_deref().map(|key| {
        let (title, blocks) = (&title, &blocks);
        move || replay_import(user, key, title, parent, blocks)
    });
    insert_once(replay.as_ref().map(|replay| replay as _), || {
        let id = js::random_uuid();
        let insert = Statement::new(
            format!(
                "INSERT INTO pages (user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
                   created_at, updated_at, version, create_key, origin_page_id)
                 SELECT ?, ?, ?, 0, ?, NULL, 0, ?, ?, ?, 1, ?, NULL
                 WHERE ? IS NULL OR EXISTS (
                   SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND database_id IS NULL)
                 RETURNING {LIVE_COLUMNS}"
            ),
            binds![user.id, id, parent, title, tail_key(user, &id, parent)?, user.now, user.now, create_key, parent, user.id, parent],
        );
        let stored = stored_blocks(blocks.clone())?;
        let mut statements = vec![insert];
        statements.extend(copied_block_statements(user, &id, &stored, user.now));
        statements.extend(index_written_page(user, &id, Some(&title), &stored));
        user.db.batch_returning(statements, live_page)
    })
}

fn stored_blocks(blocks: Vec<BlockTree>) -> Result<Vec<StoredBlock>> {
    let store = |block: PlacedBlock| {
        let mut body = Object::new();
        body.set("props", block.props);
        body.set("content", block.content);
        let content_json = js::to_json(&body);
        if content_json.len() > MAX_RECORD_JSON_BYTES {
            return invalid(refusals::BLOCK_TOO_LARGE);
        }
        Ok(StoredBlock { id: block.id, parent_block_id: block.parent_block_id, sort_key: block.sort_key, kind: block.kind, content_json })
    };
    place_blocks(blocks, None)?.into_iter().map(store).collect()
}

/// 这个键已经导入过的页面。内容对不上说明键被用在了别的导入上。
fn replay_import(user: &User, create_key: &str, title: &str, parent: Option<&str>, blocks: &[BlockTree]) -> Result<Option<LivePage>> {
    let page = user.db.first(
        &format!(
            "SELECT {LIVE_COLUMNS} FROM pages
             WHERE user_id = ? AND create_key = ? AND database_id IS NULL AND deleted_at IS NULL AND is_template = 0"
        ),
        binds![user.id, create_key],
        live_page,
    )?;
    let Some(page) = page else { return Ok(None) };
    if page.title != title || page.parent_id.as_deref() != parent || stored_tree(user, &page.id)? != blocks {
        return invalid("Idempotency key was reused with a different import");
    }
    Ok(Some(page))
}

fn stored_tree(user: &User, page_id: &str) -> Result<Vec<BlockTree>> {
    fn children_of(groups: &HashMap<Option<&str>, Vec<&PlacedBlock>>, parent: Option<&str>) -> Vec<BlockTree> {
        let tree = |block: &&PlacedBlock| BlockTree {
            kind: block.kind.clone(),
            props: block.props.clone(),
            content: block.content.clone(),
            children: children_of(groups, Some(&block.id)),
        };
        groups.get(&parent).into_iter().flatten().map(tree).collect()
    }
    let blocks: Vec<_> = live_blocks(user, page_id)?.into_iter().map(placed_block).collect();
    Ok(children_of(&siblings_of(&blocks), None))
}

/// 按编号分批查询。`sql` 以 `IN` 结尾。
fn rows_by_id<T>(user: &User, sql: &str, ids: &BTreeSet<String>, read: impl Fn(&Row) -> Result<T>) -> Result<Vec<T>> {
    let ids: Vec<&String> = ids.iter().collect();
    let mut rows = Vec::new();
    for group in ids.chunks(BIND_CHUNK) {
        let params = binds![user.id].into_iter().chain(group.iter().map(|id| id.bind())).collect();
        rows.extend(user.db.all(&format!("{sql} ({})", marks(group.len())), params, &read)?);
    }
    Ok(rows)
}

fn mentioned_page(node: &Object) -> Option<&str> {
    let props = node.get("props").filter(|_| node.get("type").and_then(Value::as_str) == Some("pageMention"))?;
    props.get("pageId")?.as_str()
}

fn collect_mentions(value: &Value, into: &mut BTreeSet<String>) {
    match value {
        Value::Array(items) => items.iter().for_each(|item| collect_mentions(item, into)),
        Value::Object(node) => {
            into.extend(mentioned_page(node).map(str::to_owned));
            node.values().for_each(|child| collect_mentions(child, into));
        }
        _ => {}
    }
}

fn collect_references(blocks: &[BlockTree], files: &mut BTreeSet<String>, pages: &mut BTreeSet<String>) {
    for block in blocks {
        if block.kind == "fileLink" {
            files.extend(block.props.get("fileId").and_then(Value::as_str).map(str::to_owned));
        }
        collect_mentions(&block.content, pages);
        collect_references(&block.children, files, pages);
    }
}

fn plain_text(text: &str) -> Value {
    let mut node = Object::new();
    node.set("type", "text");
    node.set("text", text);
    node.set("styles", Object::new());
    node.into()
}

/// 指向不存在的页面的提及改成普通文字。
fn drop_dead_mentions(value: &mut Value, live: &HashSet<String>) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(|item| drop_dead_mentions(item, live)),
        Value::Object(node) => match mentioned_page(node).filter(|page| !live.contains(*page)) {
            Some(page) => *value = plain_text(&format!("[page](page:{page})")),
            None => node.values_mut().for_each(|child| drop_dead_mentions(child, live)),
        },
        _ => {}
    }
}

/// 附件链接换成附件块，找不到的附件和页面只留下文字。
fn resolve_references(user: &User, blocks: &mut [BlockTree]) -> Result<()> {
    fn resolve(block: &mut BlockTree, files: &HashMap<String, String>, pages: &HashSet<String>) {
        drop_dead_mentions(&mut block.content, pages);
        block.children.iter_mut().for_each(|child| resolve(child, files, pages));
        if block.kind != "fileLink" {
            return;
        }
        let content_type = block.props.get("fileId").and_then(Value::as_str).and_then(|id| files.get(id));
        if let Some((content_type, kind)) = content_type.and_then(|text| Some((text, file_block_type_of(text)?))) {
            block.kind = kind.as_str().to_owned();
            block.props.set("contentType", content_type.as_str());
        } else {
            let name = block.props.get("name").and_then(Value::as_str).unwrap_or_default();
            block.content = vec![plain_text(name)].into();
            block.kind = "paragraph".to_owned();
            block.props = Object::new();
        }
    }
    let (mut files, mut pages) = (BTreeSet::new(), BTreeSet::new());
    collect_references(blocks, &mut files, &mut pages);
    let files = rows_by_id(user, "SELECT id, content_type FROM files WHERE user_id = ? AND status = 'ready' AND id IN", &files, |row| {
        Ok((row.text("id")?, row.text("content_type")?))
    })?;
    let pages = rows_by_id(user, "SELECT id FROM pages WHERE user_id = ? AND deleted_at IS NULL AND id IN", &pages, |row| row.text("id"))?;
    let (files, pages) = (files.into_iter().collect(), pages.into_iter().collect());
    blocks.iter_mut().for_each(|block| resolve(block, &files, &pages));
    Ok(())
}
