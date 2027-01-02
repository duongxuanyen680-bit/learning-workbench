//! 页面列表的翻页次序，以及搜索结果和全文索引的一致。
#![allow(clippy::unwrap_used)]

mod common;

use common::migrations;
use std::collections::{BTreeMap, BTreeSet};
use tempfile::TempDir;
use workbench_core::dal::User;
use workbench_core::dal::db::Db;
use workbench_core::dal::pages::list_page_tree;
use workbench_core::dal::search::search;
use workbench_core::domain::files::{MAX_SEARCH_RESULTS, parse_search_query};
use workbench_core::domain::ids::DEFAULT_USER_ID;
use workbench_core::http::ListQuery;
use workbench_core::runtime::migrate::apply_migrations;
use workbench_core::runtime::object_store::ObjectStore;

struct Library {
    _dir: TempDir,
    db: Db,
    objects: ObjectStore,
}

impl Library {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("workbench.sqlite")).unwrap();
        apply_migrations(&db, &migrations()).unwrap();
        let objects = ObjectStore::new(&dir.path().join("attachments")).unwrap();
        Self { _dir: dir, db, objects }
    }

    fn user(&self) -> User<'_> {
        User { db: &self.db, objects: &self.objects, id: DEFAULT_USER_ID, now: 0 }
    }

    /// 同一段 SQL 在一个事务里对每组参数执行一次。
    fn insert(&self, sql: &str, rows: &[Vec<&str>]) {
        self.db
            .with(|conn| {
                conn.execute_batch("BEGIN")?;
                for row in rows {
                    conn.execute(sql, rusqlite::params_from_iter(row))?;
                }
                Ok(conn.execute_batch("COMMIT")?)
            })
            .unwrap();
    }
}

#[test]
fn page_tree_lists_roots_first_then_children_by_parent_in_every_page_size() {
    let library = Library::new();
    // 键有重复，次序要靠编号分出先后。
    let mut pages: Vec<(String, String, String)> = (0..12).map(|n| (format!("p{n:02}"), String::new(), format!("a{}", n % 3))).collect();
    pages.extend((12..60).map(|n| (format!("p{n:02}"), format!("p{:02}", n * 7 % 12), format!("a{}", n % 4))));
    let rows: Vec<Vec<&str>> = pages.iter().map(|(id, parent, key)| vec![id.as_str(), parent, key]).collect();
    library.insert("INSERT INTO pages (user_id, id, parent_id, position, sort_key) VALUES ('usr_default', ?, NULLIF(?, ''), 0, ?)", &rows);
    library.insert("UPDATE pages SET is_template = 1 WHERE id = ?", &[vec!["p20"], vec!["p03"]]);
    library.insert("UPDATE pages SET deleted_at = 1, trashed_root = id WHERE id = ?", &[vec!["p30"]]);

    let mut expected = pages;
    expected.retain(|(id, ..)| !["p03", "p20", "p30"].contains(&id.as_str()));
    expected.sort_by(|a, b| (&a.1, &a.2, &a.0).cmp(&(&b.1, &b.2, &b.0)));
    let expected: Vec<String> = expected.into_iter().map(|(id, ..)| id).collect();

    for page_size in [1, 2, 7, 50] {
        let mut listed = Vec::new();
        let mut cursor = None;
        loop {
            let page = list_page_tree(&library.user(), &ListQuery { cursor, page_size: Some(page_size) }).unwrap();
            listed.extend(page.items.into_iter().map(|page| page.id));
            cursor = page.next_cursor;
            if cursor.is_none() {
                break;
            }
        }
        assert_eq!(listed, expected, "每页 {page_size} 条");
    }
}

#[test]
fn common_han_search_returns_what_the_index_matches() {
    let library = Library::new();
    // 编号靠前的几条文字里夹着空字符：索引会略过它，所以 b0000 命中，b0001 也命中，b0002 不命中。
    let special = ["中值\0定理", "开头\0中值定理", "中值\0理定", "中值，定理"];
    let texts: BTreeMap<String, String> = (0..900)
        .map(|n| {
            let text =
                special.get(n).map_or_else(|| format!("第 {n} 条{}", if n % 4 == 0 { "积分" } else { "中值定理" }), |text| (*text).into());
            (format!("b{n:04}"), text)
        })
        .collect();
    library.insert("INSERT INTO pages (user_id, id, position, title) VALUES ('usr_default', ?, 0, '页面')", &[vec!["page"]]);
    let blocks: Vec<Vec<&str>> = texts.iter().map(|(id, text)| vec![id.as_str(), text]).collect();
    library.insert("INSERT INTO search_docs (user_id, kind, doc_id, page_id, text) VALUES ('usr_default', 'file', ?, 'page', ?)", &blocks);

    let matched: BTreeSet<String> = library
        .db
        .all(
            "SELECT d.doc_id FROM search_fts JOIN search_docs d ON d.rowid = search_fts.rowid WHERE search_fts MATCH '\"中值定理\"'",
            vec![],
            |row| row.text("doc_id"),
        )
        .unwrap()
        .into_iter()
        .collect();
    assert!(matched.len() > 500 && matched.contains("b0000") && matched.contains("b0001") && !matched.contains("b0002"));

    let hits = search(&library.user(), &parse_search_query(Some("中值定理")).unwrap()).unwrap();
    let found: Vec<String> = hits.into_iter().map(|hit| hit.id).collect();
    let expected: Vec<String> = matched.into_iter().take(MAX_SEARCH_RESULTS).collect();
    assert_eq!(found, expected);
}
