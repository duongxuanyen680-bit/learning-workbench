//! 只读镜像：导出内容、清单保护和调度。
#![allow(clippy::unwrap_used)]

mod common;

use common::migrations;
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use workbench_core::dal::User;
use workbench_core::dal::database_rows::{create_row, trash_row};
use workbench_core::dal::databases::create_database;
use workbench_core::dal::db::Db;
use workbench_core::dal::markdown::page_markdown;
use workbench_core::dal::pages::{create_page, update_page};
use workbench_core::dal::trash::move_page_to_trash;
use workbench_core::domain::blocks::parse_block_diff;
use workbench_core::domain::databases::{DatabaseCreate, Placement, RowCreate};
use workbench_core::domain::ids::DEFAULT_USER_ID;
use workbench_core::domain::pages::{PageCreate, PagePatch};
use workbench_core::js;
use workbench_core::runtime::migrate::apply_migrations;
use workbench_core::runtime::mirror::*;
use workbench_core::runtime::object_store::ObjectStore;
use workbench_core::runtime::workspace_files::{FileIo, MIRROR_MANIFEST_FILE};

struct Library {
    dir: TempDir,
    db: Arc<Db>,
    objects: Arc<ObjectStore>,
}

impl Library {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("workbench.sqlite")).unwrap();
        apply_migrations(&db, &migrations()).unwrap();
        let objects = ObjectStore::new(&dir.path().join("attachments")).unwrap();
        Self { dir, db: Arc::new(db), objects: Arc::new(objects) }
    }

    fn user(&self) -> User<'_> {
        User { db: &self.db, objects: &self.objects, id: DEFAULT_USER_ID, now: js::now_ms() }
    }

    fn options(&self) -> MirrorOptions {
        let source = library_source(Arc::clone(&self.db), Arc::clone(&self.objects), DEFAULT_USER_ID.to_owned());
        MirrorOptions::new(self.dir.path().to_owned(), source)
    }

    fn writer(&self) -> MirrorWriter {
        let writer = MirrorWriter::new(self.options()).unwrap();
        writer.flush();
        writer
    }

    fn root(&self) -> PathBuf {
        self.dir.path().join("mirror")
    }

    fn page(&self, title: &str) -> String {
        let input = PageCreate { title: title.into(), icon: None, parent_id: None, template_id: None };
        create_page(&self.user(), &input, None).unwrap().unwrap().id
    }

    fn rename(&self, id: &str, title: &str) {
        update_page(&self.user(), id, &PagePatch { title: Some(title.into()), icon: None }).unwrap().unwrap();
    }

    fn write_block(&self, page: &str, id: &str, kind: &str, content: &str) {
        let diff = format!(
            r#"{{"upserts":[{{"id":"{id}","parentBlockId":null,"sortKey":"a0","type":"{kind}","props":{{}},"content":{content},"baseVersion":null}}],"deletes":[]}}"#
        );
        let diff = parse_block_diff(&js::parse_json(&diff).unwrap(), false).unwrap();
        workbench_core::dal::blocks::apply_block_diff(&self.user(), page, diff).unwrap().unwrap();
    }

    fn database(&self) -> String {
        let input = DatabaseCreate { page_id: self.page("库宿主"), placement: Placement::Page };
        create_database(&self.user(), input).unwrap().unwrap().id
    }

    fn row(&self, database: &str, title: &str) -> String {
        let input = RowCreate { title: title.into(), template_id: None };
        create_row(&self.user(), database, &input, None).unwrap().unwrap().id
    }
}

fn text(path: &Path) -> String {
    fs::read_to_string(path).unwrap()
}

fn json(path: &Path) -> serde_json::Value {
    serde_json::from_str(&text(path)).unwrap()
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
    names.sort_unstable();
    names
}

fn conflicts(status: &MirrorStatus) -> Vec<(&str, ConflictReason)> {
    status.conflicts.iter().map(|conflict| (conflict.relative_path.as_str(), conflict.reason)).collect()
}

fn assert_clean(status: &MirrorStatus) {
    assert_eq!(status.last_error, None);
    assert_eq!(conflicts(status), []);
}

#[test]
fn exports_notes_and_tables_and_removes_trashed_pages() {
    let library = Library::new();
    let page = library.page("公式页");
    library.write_block(&page, "mb1", "mathBlock", r#""x^2""#);
    let database = library.database();
    let writer = library.writer();

    let markdown = library.root().join(format!("pages/{page}.md"));
    let exported = text(&markdown);
    assert!(exported.contains("\n$$\nx^2\n$$\n"), "{exported}");
    assert_eq!(exported, page_markdown(&library.user(), &page).unwrap().unwrap().markdown);
    assert!(text(&library.root().join(format!("databases/{database}.csv"))).contains("\r\n"));
    assert!(text(&library.root().join("README.md")).starts_with("# 工作台只读镜像\n\n此目录"));
    let manifest = json(&library.root().join(MIRROR_MANIFEST_FILE));
    assert_eq!((manifest["version"].as_u64(), manifest["workspaceId"].is_null()), (Some(1), true));
    assert_eq!(manifest["files"][format!("pages/{page}.md")]["size"].as_u64(), Some(exported.len() as u64));

    move_page_to_trash(&library.user(), &page).unwrap();
    let status = writer.rebuild().unwrap();
    assert_clean(&status);
    assert_eq!(status.removed_count, 1);
    assert!(!markdown.exists());
}

#[test]
fn exports_every_page_beyond_one_listing_page() {
    let library = Library::new();
    let ids: Vec<String> = (1..=205).map(|i| library.page(&format!("大库笔记-{i}"))).collect();
    library.writer();
    assert_eq!(names(&library.root().join("pages")).len(), 205);
    let index = json(&library.root().join("index.json"));
    assert_eq!(index["pages"].as_array().unwrap().len(), 205);
    let last = index["pages"].as_array().unwrap().iter().find(|page| page["title"] == "大库笔记-205").unwrap();
    assert_eq!(last, &serde_json::json!({ "id": ids[204], "title": "大库笔记-205", "path": format!("pages/{}.md", ids[204]) }));
}

#[test]
fn exports_row_bodies_and_cleans_up_after_rows_are_deleted() {
    let library = Library::new();
    let database = library.database();
    let (first, second) = (library.row(&database, "错题行甲"), library.row(&database, "错题行乙"));
    library.write_block(&first, "r1", "paragraph", r#"[{"type":"text","text":"拉格朗日中值定理","styles":{}}]"#);
    let writer = library.writer();

    let rows = library.root().join(format!("databases/{database}/rows"));
    let body = rows.join(format!("{first}.md"));
    assert!(text(&body).contains("拉格朗日中值定理"));
    assert!(!library.root().join(format!("pages/{first}.md")).exists());
    let index = json(&library.root().join("index.json"));
    let entry = &index["databases"][0];
    assert_eq!(entry["csv"], format!("databases/{database}.csv"));
    let listed = entry["rows"].as_array().unwrap().iter().find(|row| row["title"] == "错题行甲").unwrap();
    assert_eq!(listed["path"], format!("databases/{database}/rows/{first}.md"));

    trash_row(&library.user(), &database, &first).unwrap();
    assert_clean(&writer.rebuild().unwrap());
    assert!(!body.exists());
    assert!(rows.join(format!("{second}.md")).exists());
    trash_row(&library.user(), &database, &second).unwrap();
    assert_clean(&writer.rebuild().unwrap());
    assert!(!library.root().join(format!("databases/{database}")).exists());
}

#[test]
fn keeps_files_it_did_not_write() {
    let library = Library::new();
    let root = library.root();
    fs::create_dir_all(root.join("pages")).unwrap();
    fs::create_dir_all(root.join("databases/photos")).unwrap();
    let strangers = [("pages/hand.md", "# 手工笔记\n"), ("databases/keep.csv", "id\n1\n"), ("databases/photos/keep.txt", "KEEP\n")];
    for (path, content) in strangers {
        fs::write(root.join(path), content).unwrap();
    }
    let untouched = || {
        for (path, content) in strangers {
            assert_eq!(text(&root.join(path)), content);
        }
    };

    let page = library.page("工作台新建笔记");
    let writer = library.writer();
    let status = writer.rebuild().unwrap();
    assert!(status.legacy_detected);
    assert!(status.legacy_preview.iter().any(|item| item.relative_path == "pages/hand.md" && item.status == LegacyState::Extra));
    for path in ["pages/hand.md", "databases/keep.csv", "databases/photos"] {
        assert!(conflicts(&status).contains(&(path, ConflictReason::UnmanagedExisting)), "{path}");
    }
    let managed = root.join(format!("pages/{page}.md"));
    assert!(managed.exists());
    drop(writer);
    untouched();

    // 重开后认得清单，内容没变就不再写。
    let writer = library.writer();
    assert_eq!(writer.rebuild().unwrap().written_count, 0);

    let relative = format!("pages/{page}.md");
    fs::write(&managed, "外部改动").unwrap();
    for _ in 0..2 {
        let status = writer.rebuild().unwrap();
        assert!(conflicts(&status).contains(&(relative.as_str(), ConflictReason::ExternallyModified)));
        move_page_to_trash(&library.user(), &page).unwrap();
    }
    assert_eq!(text(&managed), "外部改动");
    drop(writer);

    let mut options = library.options();
    options.mirror_dir_name = Some("mirror-workbench".into());
    let other = MirrorWriter::new(options).unwrap();
    other.flush();
    assert_eq!(other.status().mirror_dir_name, "mirror-workbench");
    assert!(library.dir.path().join("mirror-workbench/index.json").exists());
    untouched();
}

#[test]
fn keeps_unknown_keys_on_entries_it_does_not_rewrite() {
    let library = Library::new();
    let kept = library.page("被改过的页");
    let writer = library.writer();
    let manifest = library.root().join(MIRROR_MANIFEST_FILE);
    let relative = format!("pages/{kept}.md");
    let mut edited = json(&manifest);
    edited["extra"] = "顶层".into();
    edited["files"][&relative]["note"] = "条目".into();
    edited["files"]["README.md"]["note"] = "条目".into();
    fs::write(&manifest, edited.to_string()).unwrap();
    fs::write(library.root().join(&relative), "外部改动").unwrap();

    // 只多了未知键时清单不重写。
    writer.rebuild().unwrap();
    assert_eq!(text(&manifest), edited.to_string());

    library.page("新页");
    writer.rebuild().unwrap();
    let after = json(&manifest);
    assert_eq!(after["files"][&relative], edited["files"][&relative]);
    assert_eq!(after.get("extra"), None);
    assert_eq!(after["files"]["README.md"].get("note"), None);
}

#[test]
fn previews_an_older_mirror_against_the_current_content() {
    let library = Library::new();
    let page = library.page("对照");
    drop(library.writer());
    fs::remove_file(library.root().join(MIRROR_MANIFEST_FILE)).unwrap();
    fs::write(library.root().join("index.json"), "别的内容").unwrap();

    let writer = library.writer();
    let status = writer.status();
    let state = |path: &str| status.legacy_preview.iter().find(|item| item.relative_path == path).map(|item| item.status);
    assert_eq!(state(&format!("pages/{page}.md")), Some(LegacyState::Same));
    assert_eq!(state("index.json"), Some(LegacyState::Different));
    // 之后几轮仍带着第一次的对照结果。
    assert_eq!(writer.rebuild().unwrap().legacy_preview.len(), status.legacy_preview.len());
}

#[test]
fn refuses_a_manifest_it_cannot_trust() {
    let library = Library::new();
    library.page("清单");
    drop(library.writer());
    let manifest = library.root().join(MIRROR_MANIFEST_FILE);
    let own = text(&manifest);

    let cases = [
        (own.replace("\"version\": 1", "\"version\": 2"), "无法读取镜像清单，已停止同步"),
        (own.replace("\"README.md\": {", "\"../README.md\": {"), "无法读取镜像清单，已停止同步"),
        (own.replace("\"workspaceId\": null", "\"workspaceId\": \"w-other\""), "请检查镜像目录和清单是否可用"),
    ];
    for (content, message) in cases {
        fs::write(&manifest, &content).unwrap();
        let mut options = library.options();
        options.workspace_id = Some("w-mine".into());
        let writer = MirrorWriter::new(options).unwrap();
        writer.flush();
        let status = writer.status();
        assert_eq!((status.error_code, status.last_error.as_deref()), (Some("MIRROR_FAILED"), Some(message)));
        assert_eq!(text(&manifest), content);
    }
}

#[cfg(unix)]
#[test]
fn does_not_write_through_a_linked_directory() {
    let library = Library::new();
    library.page("链接");
    let outside = tempfile::tempdir().unwrap();
    fs::create_dir_all(library.root()).unwrap();
    std::os::unix::fs::symlink(outside.path(), library.root().join("pages")).unwrap();
    let status = library.writer().status();
    assert!(conflicts(&status).iter().any(|(_, reason)| *reason == ConflictReason::PathTypeConflict));
    assert_eq!(names(outside.path()), Vec::<String>::new());
}

/// 打开开关后，清单替换失败。
struct BrokenManifest(AtomicBool);

impl FileIo for BrokenManifest {
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        if self.0.load(Ordering::SeqCst) && to.file_name().is_some_and(|name| name == MIRROR_MANIFEST_FILE) {
            return Err(io::Error::from_raw_os_error(if cfg!(windows) { 1117 } else { 5 }));
        }
        fs::rename(from, to)
    }
}

#[test]
fn recognises_its_own_files_after_a_failed_manifest_update() {
    static BROKEN: BrokenManifest = BrokenManifest(AtomicBool::new(false));
    let library = Library::new();
    let manifest = library.root().join(MIRROR_MANIFEST_FILE);
    let open = || {
        let mut options = library.options();
        options.io = &BROKEN;
        let writer = MirrorWriter::new(options).unwrap();
        writer.flush();
        writer
    };
    let writer = open();
    let fail_manifest = |writer: &MirrorWriter| {
        let saved = text(&manifest);
        BROKEN.0.store(true, Ordering::SeqCst);
        let status = writer.rebuild().unwrap();
        BROKEN.0.store(false, Ordering::SeqCst);
        assert_eq!((status.error_code, status.last_error.as_deref()), (Some("EIO"), Some("磁盘读写失败")));
        assert_eq!(text(&manifest), saved);
    };

    let page = library.page("第一版");
    fail_manifest(&writer);
    let managed = library.root().join(format!("pages/{page}.md"));
    assert!(text(&managed).contains("第一版"));

    // 同一进程内，内容又有变化时仍应更新。
    library.rename(&page, "第二版");
    assert_clean(&writer.rebuild().unwrap());
    assert!(text(&managed).contains("第二版"));

    // 写出文件后进程中断：清单停在旧版，重开后按相同内容补记。
    let stale = text(&manifest);
    library.rename(&page, "第三版");
    drop(writer);
    drop(open());
    fs::write(&manifest, &stale).unwrap();
    assert_clean(&open().status());
    assert!(text(&managed).contains("第三版"));

    // 不在清单中的文件即使内容相同也不认领，重建多少次都保留。
    let complete = text(&manifest);
    let mut foreign = json(&manifest);
    foreign["files"].as_object_mut().unwrap().remove(&format!("pages/{page}.md"));
    fs::write(&manifest, foreign.to_string()).unwrap();
    let writer = open();
    for _ in 0..2 {
        let status = writer.rebuild().unwrap();
        assert_eq!(conflicts(&status), [(format!("pages/{page}.md").as_str(), ConflictReason::UnmanagedExisting)]);
    }
    drop(writer);
    fs::write(&manifest, complete).unwrap();
    let writer = open();
    assert_clean(&writer.status());

    // 清单失败后又被外部修改的文件不能覆盖。
    library.rename(&page, "第四版");
    fail_manifest(&writer);
    fs::write(&managed, "外部改动").unwrap();
    let status = writer.rebuild().unwrap();
    assert_eq!(conflicts(&status), [(format!("pages/{page}.md").as_str(), ConflictReason::ExternallyModified)]);
    assert_eq!(text(&managed), "外部改动");
}

/// 可控的内容来源：记次数，可以让导出停在半路，可以失败一次。
#[derive(Default)]
struct Fake {
    calls: AtomicUsize,
    version: AtomicUsize,
    fail_next: AtomicBool,
    /// 测试持有这把锁时，导出停在取内容这一步。
    gate: Mutex<()>,
}

impl Fake {
    fn source(self: &Arc<Self>) -> Collect {
        let fake = Arc::clone(self);
        Box::new(move || {
            fake.calls.fetch_add(1, Ordering::SeqCst);
            let version = fake.version.load(Ordering::SeqCst);
            drop(fake.gate.lock().unwrap());
            if fake.fail_next.swap(false, Ordering::SeqCst) {
                return Err(workbench_core::error::AppError::internal("模拟导出失败"));
            }
            let mut content = MirrorContent::default();
            content.add("pages/p1.md", format!("v{version}"), FileKind::Page)?;
            Ok(content)
        })
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }

    /// 等后台线程开始第 `calls` 次导出。导出耗时随磁盘快慢变化，不能按固定时长等；上限只用来发现卡死。
    fn wait_for_calls(&self, calls: usize) {
        let started = Instant::now();
        while self.calls() < calls {
            assert!(started.elapsed() < Duration::from_secs(60), "第 {calls} 次导出一直没有开始");
            sleep(Duration::from_millis(5));
        }
    }

    fn set(&self, version: usize) {
        self.version.store(version, Ordering::SeqCst);
    }
}

#[test]
fn merges_writes_runs_one_export_at_a_time_and_retries_after_failure() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Arc::new(Fake::default());
    let seen = Arc::new(Mutex::new(BTreeMap::new()));
    let mut options = MirrorOptions::new(dir.path().to_owned(), fake.source());
    options.debounce = Duration::from_millis(200);
    let record = Arc::clone(&seen);
    options.on_status = Some(Box::new(move |status| {
        *record.lock().unwrap().entry(status.error_code).or_insert(0) += 1;
    }));
    let writer = MirrorWriter::new(options).unwrap();
    writer.flush();
    assert_eq!(fake.calls(), 1, "启动时导出一次");
    let page = dir.path().join("mirror/pages/p1.md");

    for version in 1..=5 {
        fake.set(version);
        writer.schedule(false);
        sleep(Duration::from_millis(20));
    }
    assert_eq!(fake.calls(), 1, "防抖窗口内不导出");
    // 防抖到期后自己开始；`flush` 只等这一轮写完，多排了一轮的话次数会超过 2。
    fake.wait_for_calls(2);
    writer.flush();
    assert_eq!((fake.calls(), text(&page).as_str()), (2, "v5"));

    // 导出进行中的新请求在本轮后补跑一轮。
    let held = fake.gate.lock().unwrap();
    fake.set(6);
    writer.schedule(false);
    fake.wait_for_calls(3);
    fake.set(7);
    writer.schedule(false);
    sleep(Duration::from_millis(300));
    assert_eq!(fake.calls(), 3, "上一轮没结束时不开始下一轮");
    drop(held);
    writer.flush();
    assert_eq!((fake.calls(), text(&page).as_str()), (4, "v7"));

    fake.fail_next.store(true, Ordering::SeqCst);
    fake.set(8);
    writer.schedule(true);
    writer.flush();
    let failed = writer.status();
    assert_eq!((failed.last_error.as_deref(), failed.body_pending), (Some("请检查镜像目录和清单是否可用"), true));
    assert_eq!(text(&page), "v7", "失败时保留上一版");
    fake.set(9);
    writer.schedule(false);
    writer.flush();
    assert_eq!((text(&page).as_str(), writer.status().body_pending), ("v9", false));
    assert_eq!(seen.lock().unwrap().get(&Some("MIRROR_FAILED")), Some(&1));

    // 关闭时把还在防抖里的变更导出一次，之后不再接受调度。
    fs::write(dir.path().join("mirror/pages/stale.md"), "旧").unwrap();
    fs::write(dir.path().join("mirror/pages/.tmp-leftover"), "旧").unwrap();
    fake.set(10);
    writer.schedule(false);
    writer.close();
    assert_eq!(text(&page), "v10");
    assert_eq!(names(&dir.path().join("mirror/pages")), ["p1.md", "stale.md"]);
    assert!(conflicts(&writer.status()).contains(&("pages/stale.md", ConflictReason::UnmanagedExisting)));
    let calls = fake.calls();
    writer.schedule(false);
    writer.flush();
    sleep(Duration::from_millis(400));
    assert_eq!(fake.calls(), calls);
    assert_eq!(writer.rebuild().unwrap_err().to_string(), "镜像已关闭");
}

#[test]
#[allow(clippy::panic)]
fn keeps_running_after_a_panic_while_collecting() {
    let dir = tempfile::tempdir().unwrap();
    let writer = MirrorWriter::new(MirrorOptions::new(dir.path().to_owned(), Box::new(|| panic!("模拟崩溃")))).unwrap();
    writer.flush();
    assert_eq!(writer.status().error_code, Some("MIRROR_FAILED"));
    assert_eq!(writer.rebuild().unwrap().error_code, Some("MIRROR_FAILED"));
    writer.close();
}

#[test]
fn rejects_an_unusable_directory_name() {
    let library = Library::new();
    for name in ["", "..", "a/b", "CON"] {
        let mut options = library.options();
        options.mirror_dir_name = Some(name.into());
        assert_eq!(MirrorWriter::new(options).err().unwrap().to_string(), "镜像目录名无效", "{name}");
    }
}

#[test]
fn a_panicking_status_callback_does_not_stop_the_export_thread() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Arc::new(Fake::default());
    let mut options = MirrorOptions::new(dir.path().to_owned(), fake.source());
    options.on_status = Some(Box::new(|_| panic!("回调出错")));
    let writer = MirrorWriter::new(options).unwrap();
    writer.flush();
    writer.schedule(false);
    writer.flush();
    assert_eq!(fake.calls(), 2);
}
