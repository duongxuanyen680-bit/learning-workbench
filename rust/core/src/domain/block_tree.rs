use crate::domain::sort_key::sort_key_between;
use crate::error::Result;
use crate::js::{self, Object, Value};
use std::collections::HashMap;

/// 还没写进页面的内容块，父子关系用嵌套表示。
#[derive(Debug, Clone, PartialEq)]
pub struct BlockTree {
    pub kind: String,
    pub props: Object,
    pub content: Value,
    pub children: Vec<BlockTree>,
}

/// 页面里的内容块，父子关系和顺序用 `parent_block_id` 与 `sort_key` 表示。
#[derive(Debug, Clone, PartialEq)]
pub struct PlacedBlock {
    pub id: String,
    pub parent_block_id: Option<String>,
    pub sort_key: String,
    pub kind: String,
    pub props: Object,
    pub content: Value,
}

/// 给每一块分配编号和位置，父块在子块前面。`after` 是同级里排在它们前面的那一块的键。
pub fn place_blocks(roots: Vec<BlockTree>, after: Option<&str>) -> Result<Vec<PlacedBlock>> {
    fn place(siblings: Vec<BlockTree>, parent: Option<&str>, after: Option<&str>, placed: &mut Vec<PlacedBlock>) -> Result<()> {
        let mut previous = after.map(str::to_owned);
        for BlockTree { kind, props, content, children } in siblings {
            let id = js::random_uuid();
            let sort_key = sort_key_between(previous.as_deref(), None)?;
            previous = Some(sort_key.clone());
            placed.push(PlacedBlock { id: id.clone(), parent_block_id: parent.map(str::to_owned), sort_key, kind, props, content });
            place(children, Some(&id), None, placed)?;
        }
        Ok(())
    }
    let mut placed = Vec::new();
    place(roots, None, after, &mut placed)?;
    Ok(placed)
}

/// 能按同级次序排列的块。
pub trait Sibling {
    fn id(&self) -> &str;
    fn parent_block_id(&self) -> Option<&str>;
    fn sort_key(&self) -> &str;
}

impl Sibling for PlacedBlock {
    fn id(&self) -> &str {
        &self.id
    }
    fn parent_block_id(&self) -> Option<&str> {
        self.parent_block_id.as_deref()
    }
    fn sort_key(&self) -> &str {
        &self.sort_key
    }
}

/// 按父块分组并排好序。键相同时按编号排，保证每次结果一致。None 是顶层。
pub fn siblings_of<T: Sibling>(blocks: &[T]) -> HashMap<Option<&str>, Vec<&T>> {
    let mut groups: HashMap<Option<&str>, Vec<&T>> = HashMap::new();
    for block in blocks {
        groups.entry(block.parent_block_id()).or_default().push(block);
    }
    for group in groups.values_mut() {
        group.sort_by(|a, b| js::compare(a.sort_key(), b.sort_key()).then_with(|| js::compare(a.id(), b.id())));
    }
    groups
}
