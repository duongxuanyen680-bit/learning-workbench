use crate::domain::block_tree::{BlockTree, PlacedBlock, siblings_of};
use crate::domain::csv::MAX_IMPORT_TEXT_BYTES;
use crate::domain::files::FileBlockType;
use crate::domain::ids::{is_row_id, parse_optional_row_id};
use crate::domain::pages::parse_page_title;
use crate::domain::values::read_record;
use crate::error::{Result, invalid};
use crate::js::{self, Object, Value};
use std::collections::HashMap;

pub const MAX_MARKDOWN_REQUEST_BYTES: usize = 2_000_000;
const MAX_MARKDOWN_BLOCKS: usize = 500;

pub struct MarkdownImport {
    pub markdown: String,
    pub parent_id: Option<String>,
}

pub fn parse_markdown_import(value: &Value) -> Result<MarkdownImport> {
    let body = read_record(value, "Invalid import")?;
    let Some(markdown) = body.get("markdown").and_then(Value::as_str).filter(|_| body.has("parentId")) else {
        return invalid("Invalid import");
    };
    if markdown.len() > MAX_IMPORT_TEXT_BYTES {
        return invalid("Import is too large");
    }
    Ok(MarkdownImport { markdown: markdown.to_owned(), parent_id: parse_optional_row_id(body.get("parentId"))? })
}

type Children<'a> = HashMap<Option<&'a str>, Vec<&'a PlacedBlock>>;

fn children<'a, 'm>(of: &'m Children<'a>, block: &'m str) -> &'m [&'a PlacedBlock] {
    of.get(&Some(block)).map_or(&[], Vec::as_slice)
}

pub fn page_to_markdown(title: &str, blocks: &[PlacedBlock]) -> String {
    let tree = siblings_of(blocks);
    let mut chunks = Vec::new();
    for block in tree.get(&None).into_iter().flatten() {
        render_chunks(block, &tree, &mut chunks);
    }
    chunks.retain(|chunk| !chunk.is_empty());
    let mut text = format!("# {}\n", one_line(title));
    if !chunks.is_empty() {
        text += "\n";
        text += &chunks.join("\n\n");
        text += "\n";
    }
    text
}

/// 连续的换行换成一个空格。
fn one_line(title: &str) -> String {
    let breaks = ['\r', '\n'];
    let mut line = String::with_capacity(title.len());
    let mut rest = title;
    while let Some(at) = rest.find(breaks) {
        line += &rest[..at];
        line.push(' ');
        rest = rest[at..].trim_start_matches(breaks);
    }
    line + rest
}

fn is_columns(kind: &str) -> bool {
    matches!(kind, "columnList" | "column")
}

fn is_list(kind: &str) -> bool {
    matches!(kind, "bulletListItem" | "numberedListItem" | "checkListItem")
}

fn render_chunks(block: &PlacedBlock, tree: &Children, chunks: &mut Vec<String>) {
    if is_columns(&block.kind) {
        children(tree, &block.id).iter().for_each(|child| render_chunks(child, tree, chunks));
    } else if is_list(&block.kind) {
        let mut lines = Vec::new();
        render_list(block, 0, tree, &mut lines);
        chunks.push(lines.join("\n"));
    } else {
        chunks.push(render_leaf(block));
    }
}

/// 列表最多写两层，更深的内容逐行展开。
fn render_list(block: &PlacedBlock, depth: usize, tree: &Children, lines: &mut Vec<String>) {
    let indent = if depth == 0 { "" } else { "  " };
    lines.push(format!("{indent}{}{}", marker(block), render_inline(&block.content)));
    for child in children(tree, &block.id) {
        if depth == 0 && is_list(&child.kind) {
            render_list(child, 1, tree, lines);
        } else {
            spill(child, tree, lines);
        }
    }
}

fn spill(block: &PlacedBlock, tree: &Children, lines: &mut Vec<String>) {
    lines.push(match block.kind.as_str() {
        "paragraph" | "callout" | "toggleListItem" | "quote" | "heading" => render_inline(&block.content),
        kind if is_list(kind) => render_inline(&block.content),
        kind if is_columns(kind) => String::new(),
        _ => render_leaf(block),
    });
    children(tree, &block.id).iter().for_each(|child| spill(child, tree, lines));
}

fn render_leaf(block: &PlacedBlock) -> String {
    let prop = |name| block.props.get(name).and_then(Value::as_str).unwrap_or_default();
    let plain = block.content.as_str().unwrap_or_default();
    match block.kind.as_str() {
        "heading" => {
            let marks = match block.props.get("level").and_then(Value::as_f64) {
                Some(2.0) => "##",
                Some(3.0) => "###",
                _ => "#",
            };
            format!("{marks} {}", render_inline(&block.content))
        }
        "quote" => format!("> {}", render_inline(&block.content)),
        "codeBlock" => format!("```{}\n{plain}\n```", prop("language")),
        "divider" => "---".to_owned(),
        "mathBlock" => format!("$$\n{plain}\n$$"),
        "databaseBlock" => "数据库".to_owned(),
        "table" => table_text(&block.content),
        kind if FileBlockType::parse(kind).is_some() => format!("[{}](file:{})", prop("name"), prop("fileId")),
        _ => render_inline(&block.content),
    }
}

fn table_text(content: &Value) -> String {
    let rows = content.get("rows").and_then(Value::as_array).unwrap_or_default();
    let line = |row: &Value| row.as_array().unwrap_or_default().iter().map(render_inline).collect::<Vec<_>>().join(" | ");
    rows.iter().map(line).collect::<Vec<_>>().join("\n")
}

fn marker(block: &PlacedBlock) -> &'static str {
    match block.kind.as_str() {
        "checkListItem" if block.props.get("checked").and_then(Value::as_bool) == Some(true) => "- [x] ",
        "checkListItem" => "- [ ] ",
        "numberedListItem" => "1. ",
        _ => "- ",
    }
}

fn render_inline(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(nodes) => nodes.iter().map(render_node).collect(),
        node => render_node(node),
    }
}

fn render_node(node: &Value) -> String {
    let text = node.get("text").and_then(Value::as_str);
    let prop = |name| node.get("props").and_then(|props| props.get(name)).and_then(Value::as_str).unwrap_or_default();
    match node.get("type").and_then(Value::as_str) {
        Some("text") if text.is_some() => wrap_styles(text.unwrap_or_default(), node.get("styles")),
        Some("link") => {
            let inner = node.get("content").map(render_inline).unwrap_or_default();
            match node.get("href").and_then(Value::as_str) {
                Some(href) if is_web_link(href) => format!("[{inner}]({href})"),
                _ => inner,
            }
        }
        Some("mathInline") => format!("${}$", prop("formula")),
        Some("pageMention") => format!("[page](page:{})", prop("pageId")),
        _ => text.unwrap_or_default().to_owned(),
    }
}

fn is_web_link(href: &str) -> bool {
    href.starts_with("http://") || href.starts_with("https://")
}

fn wrap_styles(text: &str, styles: Option<&Value>) -> String {
    let mut out = text.to_owned();
    for (style, mark) in [("code", "`"), ("strike", "~~"), ("italic", "*"), ("bold", "**")] {
        if styles.and_then(|styles| styles.get(style)).and_then(Value::as_bool) == Some(true) {
            out = format!("{mark}{out}{mark}");
        }
    }
    out
}

/// 从 Markdown 读出标题和正文。没有一级标题时标题为空，按页面标题的规则处理。
pub fn markdown_to_page(markdown: &str) -> Result<(String, Vec<BlockTree>)> {
    if markdown.len() > MAX_IMPORT_TEXT_BYTES {
        return invalid("Import is too large");
    }
    let source = markdown.strip_prefix('\u{FEFF}').unwrap_or(markdown).replace("\r\n", "\n").replace('\r', "\n");
    let (title, body) = match source.strip_prefix("# ") {
        None => ("", source.as_str()),
        Some(rest) => {
            let (title, body) = rest.split_once('\n').unwrap_or((rest, ""));
            (title, body.strip_prefix('\n').unwrap_or(body))
        }
    };
    Ok((parse_page_title(Some(&title.into()))?, parse_blocks(body)?))
}

fn object<const N: usize>(fields: [(&str, Value); N]) -> Object {
    let mut object = Object::new();
    for (key, value) in fields {
        object.set(key, value);
    }
    object
}

fn draft(kind: &str, props: Object, content: impl Into<Value>) -> BlockTree {
    BlockTree { kind: kind.to_owned(), props, content: content.into(), children: Vec::new() }
}

fn parse_blocks(body: &str) -> Result<Vec<BlockTree>> {
    let lines: Vec<&str> = body.split('\n').collect();
    let mut blocks: Vec<BlockTree> = Vec::new();
    let mut count = 0;
    let mut take = |block: BlockTree| {
        count += 1;
        if count > MAX_MARKDOWN_BLOCKS { invalid("Too many blocks") } else { Ok(block) }
    };
    let mut index = 0;
    while let Some(line) = lines.get(index).copied() {
        index += 1;
        if line.is_empty() {
            continue;
        }
        let rest = lines.get(index..).unwrap_or_default();
        if let Some(language) = line.strip_prefix("```") {
            let code: Vec<&str> = rest.iter().copied().take_while(|line| !line.starts_with("```")).collect();
            index += code.len() + 1;
            let language = js::trim(language);
            let props = if language.is_empty() { Object::new() } else { object([("language", language.into())]) };
            blocks.push(take(draft("codeBlock", props, code.join("\n")))?);
        } else if line == "$$"
            && let Some(length) = rest.iter().position(|line| *line == "$$")
        {
            index += length + 1;
            let text: Vec<&str> = rest.iter().copied().take(length).collect();
            blocks.push(take(draft("paragraph", Object::new(), parse_inline(&text.join("\n"))))?);
        } else if line == "---" {
            blocks.push(take(draft("divider", Object::new(), Value::Null))?);
        } else if let Some((level, text)) = heading_line(line) {
            blocks.push(take(draft("heading", object([("level", level.into())]), parse_inline(text)))?);
        } else if let Some(text) = line.strip_prefix("> ") {
            blocks.push(take(draft("quote", Object::new(), parse_inline(text)))?);
        } else if let Some((name, id)) = file_line(line) {
            blocks.push(take(draft("fileLink", object([("fileId", id.into()), ("name", name.into())]), Value::Null))?);
        } else if let Some((false, item)) = list_line(line) {
            blocks.push(take(item)?);
            while let Some((nested, item)) = lines.get(index).and_then(|line| list_line(line)) {
                let item = take(item)?;
                match blocks.last_mut() {
                    Some(parent) if nested => parent.children.push(item),
                    _ => blocks.push(item),
                }
                index += 1;
            }
        } else {
            blocks.push(take(draft("paragraph", Object::new(), parse_inline(line)))?);
        }
    }
    Ok(blocks)
}

/// 正则里的 `.` 不匹配这两个行分隔符，含有它们的行不算标题或列表。
fn has_line_separator(text: &str) -> bool {
    text.contains(['\u{2028}', '\u{2029}'])
}

/// `/^(#{1,3}) (.+)$/`
fn heading_line(line: &str) -> Option<(f64, &str)> {
    let (marks, text) = line.split_once(' ')?;
    let level = match marks {
        "#" => 1.0,
        "##" => 2.0,
        "###" => 3.0,
        _ => return None,
    };
    (!text.is_empty() && !has_line_separator(text)).then_some((level, text))
}

/// `/^\[([^\]\r\n]+)\]\(file:([A-Za-z0-9_-]{1,80})\)$/`
fn file_line(line: &str) -> Option<(&str, &str)> {
    let (name, id) = line.strip_prefix('[')?.strip_suffix(')')?.split_once("](file:")?;
    (!name.is_empty() && !name.contains(']') && is_row_id(id)).then_some((name, id))
}

/// `/^( *)(- \[(x| )\] |- |\d+\. )(.*)$/`，只认不缩进和缩进两格。返回是否缩进和读出的块。
fn list_line(line: &str) -> Option<(bool, BlockTree)> {
    let text = line.trim_start_matches(' ');
    let nested = match line.len() - text.len() {
        0 => false,
        2 => true,
        _ => return None,
    };
    let (kind, props, text) = if let Some(text) = text.strip_prefix("- [x] ") {
        ("checkListItem", object([("checked", true.into())]), text)
    } else if let Some(text) = text.strip_prefix("- [ ] ") {
        ("checkListItem", object([("checked", false.into())]), text)
    } else if let Some(text) = text.strip_prefix("- ") {
        ("bulletListItem", Object::new(), text)
    } else {
        let rest = text.trim_start_matches(|c: char| c.is_ascii_digit());
        let numbered = rest.strip_prefix(". ").filter(|_| rest.len() < text.len())?;
        ("numberedListItem", Object::new(), numbered)
    };
    (!has_line_separator(text)).then(|| (nested, draft(kind, props, parse_inline(text))))
}

#[derive(Default)]
struct Styles {
    bold: bool,
    italic: bool,
    strike: bool,
    code: bool,
}

fn text_node(text: &str, styles: &Styles) -> Value {
    let mut set = Object::new();
    for (style, on) in [("bold", styles.bold), ("italic", styles.italic), ("strike", styles.strike), ("code", styles.code)] {
        if on {
            set.set(style, true);
        }
    }
    object([("type", "text".into()), ("text", text.into()), ("styles", set.into())]).into()
}

fn parse_inline(source: &str) -> Vec<Value> {
    fn flush(text: &mut String, styles: &Styles, nodes: &mut Vec<Value>) {
        if !text.is_empty() {
            nodes.push(text_node(text, styles));
            text.clear();
        }
    }
    let mut nodes = Vec::new();
    let mut styles = Styles::default();
    let mut text = String::new();
    let mut rest = source;
    while let Some(next) = rest.chars().next() {
        let mark = ["`", "**", "~~", "*"].into_iter().find(|mark| rest.starts_with(mark)).filter(|mark| !styles.code || *mark == "`");
        if let Some(mark) = mark {
            flush(&mut text, &styles, &mut nodes);
            let flag = match mark {
                "`" => &mut styles.code,
                "**" => &mut styles.bold,
                "~~" => &mut styles.strike,
                _ => &mut styles.italic,
            };
            *flag = !*flag;
            rest = &rest[mark.len()..];
        } else if !styles.code
            && let Some((mut linked, after)) = read_link(rest)
        {
            flush(&mut text, &styles, &mut nodes);
            nodes.append(&mut linked);
            rest = after;
        } else {
            text.push(next);
            rest = &rest[next.len_utf8()..];
        }
    }
    flush(&mut text, &styles, &mut nodes);
    nodes
}

/// 读出 `source` 开头的链接和它后面的文字。不是网址的链接只留下文字。
fn read_link(source: &str) -> Option<(Vec<Value>, &str)> {
    let (label, rest) = source.strip_prefix('[')?.split_once("](")?;
    let (href, rest) = rest.split_once(')')?;
    if let Some(page) = href.strip_prefix("page:").filter(|page| label == "page" && is_row_id(page)) {
        let props = object([("pageId", page.into())]);
        return Some((vec![object([("type", "pageMention".into()), ("props", props.into())]).into()], rest));
    }
    let nodes = parse_inline(label);
    if is_web_link(href) {
        return Some((vec![object([("type", "link".into()), ("href", href.into()), ("content", nodes.into())]).into()], rest));
    }
    Some((nodes, rest))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree_value(tree: &BlockTree) -> Value {
        let children = tree.children.iter().map(tree_value).collect::<Vec<_>>();
        let props = Value::from(tree.props.clone());
        object([("type", tree.kind.as_str().into()), ("props", props), ("content", tree.content.clone()), ("children", children.into())])
            .into()
    }

    fn placed(value: &Value) -> PlacedBlock {
        let text = |key| value.get(key).and_then(Value::as_str).map(str::to_owned);
        PlacedBlock {
            id: text("id").unwrap(),
            parent_block_id: text("parentBlockId"),
            sort_key: text("sortKey").unwrap(),
            kind: text("type").unwrap(),
            props: value.get("props").unwrap().as_object().unwrap().clone(),
            content: value.get("content").unwrap().clone(),
        }
    }

    /// 核对 `rust/cases/markdown.mjs` 用 TypeScript 实现生成的结果。
    #[test]
    fn matches_the_typescript_results() {
        let cases = js::parse_json(include_str!("markdown_cases.json")).unwrap();
        let list = |key| cases.get(key).and_then(Value::as_array).unwrap();
        for case in list("parse") {
            let found = match markdown_to_page(case.get("source").unwrap().as_str().unwrap()) {
                Ok((title, blocks)) => {
                    let blocks: Vec<Value> = blocks.iter().map(tree_value).collect();
                    object([("title", title.into()), ("blocks", blocks.into())]).into()
                }
                Err(error) => Value::from(error.to_string()),
            };
            assert_eq!(js::to_json(&found), js::to_json(case.get("result").unwrap()), "{case:?}");
        }
        for case in list("render") {
            let blocks: Vec<_> = case.get("blocks").and_then(Value::as_array).unwrap().iter().map(placed).collect();
            let found = page_to_markdown(case.get("title").and_then(Value::as_str).unwrap(), &blocks);
            assert_eq!(found, case.get("result").unwrap().as_str().unwrap(), "{case:?}");
        }
    }
}
