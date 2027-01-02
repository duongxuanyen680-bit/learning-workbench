//! `stand_cases.json` 由 `node rust/cases/html-stand.mjs` 生成，另加整套流程的检查。

use super::protocol::{BlockedTracker, extract_local_html_entry_id, is_allowed_subframe_navigation_url, serve};
use super::registry::*;
use std::fs;
use std::io::Read;
use std::path::Path;
use workbench_core::http::{Body, Request, Response};
use workbench_core::js::{self, Value};
use workbench_core::runtime::data_files::HTML_REGISTRY_FILE;
use workbench_core::runtime::paths::real_path;

// 只有按 Linux 路径录制的检查用到。
#[cfg(unix)]
use {
    super::api::{WorkspaceControl, WorkspaceStatus, handle},
    std::{cell::Cell, collections::BTreeMap, path::PathBuf},
    workbench_core::error::{AppError, Result},
    workbench_core::runtime::mirror::MirrorStatus,
};

fn cases() -> Value {
    js::parse_json(include_str!("stand_cases.json")).unwrap()
}

fn list<'a>(value: &'a Value, name: &str) -> &'a [Value] {
    value.get(name).and_then(Value::as_array).unwrap()
}

fn row(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

#[cfg(unix)]
fn strings(value: &Value) -> impl Iterator<Item = (&str, &str)> {
    value.as_object().unwrap().iter().map(|(key, value)| (key, text(value)))
}

#[cfg(unix)]
fn symlink(target: &Path, link: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}

#[cfg(windows)]
fn symlink(target: &Path, link: &Path) {
    use std::os::windows::fs::{symlink_dir, symlink_file};
    if target.is_dir() { symlink_dir(target, link) } else { symlink_file(target, link) }.unwrap();
}

/// 按样本建出文件和链接，返回临时目录和它的真实路径。样本里有 Windows 不允许的文件名，路径也按 Linux 录制。
#[cfg(unix)]
fn tree(cases: &Value) -> (tempfile::TempDir, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let root = real_path(temp.path()).unwrap();
    for (name, content) in strings(cases.get("files").unwrap()) {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }
    for (name, target) in strings(cases.get("links").unwrap()) {
        symlink(&root.join(target), &root.join(name));
    }
    (temp, root)
}

fn request<'a>(method: &str, url: &str, range: Option<&str>, body: &'a [u8]) -> Request<'a> {
    let headers = range.map(|range| ("range".to_owned(), range.to_owned())).into_iter().collect();
    Request::new(method, url, headers, Box::new(body)).unwrap_or_else(|_| panic!("unparsable {url}"))
}

fn body_text(response: Response) -> String {
    match response.body {
        Body::Empty => String::new(),
        Body::Bytes(bytes) => String::from_utf8(bytes).unwrap(),
        Body::File { mut file, len } => {
            let mut text = String::new();
            file.read_to_string(&mut text).unwrap();
            assert_eq!(text.len() as u64, len);
            text
        }
    }
}

fn get(registry: &HtmlRegistry, blocked: &BlockedTracker, url: &str) -> (u16, String) {
    let response = serve(&request("GET", url, None, b""), |id| registry.get(id), blocked);
    (response.status, body_text(response))
}

#[cfg(unix)]
#[test]
fn protocol_answers_match_the_recorded_ones() {
    let cases = cases();
    let (_temp, root) = tree(&cases);
    let data = root.join("serve-data");
    fs::create_dir(&data).unwrap();
    let registry_text = text(cases.get("registry").unwrap()).replace("$ROOT", root.to_str().unwrap());
    fs::write(data.join(HTML_REGISTRY_FILE), registry_text).unwrap();
    let registry = HtmlRegistry::default();
    registry.load(&data);
    assert_eq!(registry.list().1, None);

    let common: BTreeMap<&str, &str> =
        strings(cases.get("common").unwrap()).chain([("content-security-policy", text(cases.get("csp").unwrap()))]).collect();
    let mut wrong = Vec::new();
    for case in list(&cases, "serve") {
        let [url, method, range, status, header_set, body, event] = row(case) else { panic!("row") };
        let blocked = BlockedTracker::default();
        let request = request(text(method), text(url), range.as_str(), b"");
        let response = serve(&request, |id| registry.get(id), &blocked);

        let mut expected = common.clone();
        let index = header_set.as_f64().unwrap() as usize;
        expected.extend(strings(&list(&cases, "headerSets")[index]));
        let headers = response.headers.clone();
        let actual: BTreeMap<&str, &str> = headers.iter().map(|(name, value)| (*name, value.as_ref())).collect();
        assert_eq!(actual.len(), headers.len(), "duplicate header on {url:?}");
        let status_matches = f64::from(response.status) == status.as_f64().unwrap();
        let headers_match = actual == expected;
        let response_status = response.status;
        let got = body_text(response).replace(root.to_str().unwrap(), "$ROOT");
        let events = match event {
            Value::Null => {
                ["file", "grant", "grantdata", "dir", "dirdata", "gone", "filelink", "dirlink", "assetlink", "index", "nested", "unknown"]
                    .iter()
                    .all(|id| blocked.summary(id).total == 0)
            }
            event => {
                let [id, reason, target] = row(event) else { panic!("event") };
                let summary = blocked.summary(text(id));
                summary.total == 1
                    && summary.recent.front().is_some_and(|seen| {
                        js::to_json(&seen.reason) == js::to_json(reason)
                            && seen.target == text(target)
                            && seen.status == Some(response_status)
                    })
            }
        };
        if !(status_matches && headers_match && got == text(body) && events) {
            wrong.push(format!("{} {got:?} {actual:?} events_match={events}: {}", response_status, js::to_json(case)));
        }
    }
    assert!(wrong.is_empty(), "{} differ, first:\n{}", wrong.len(), wrong.iter().take(12).cloned().collect::<Vec<_>>().join("\n"));
}

#[test]
fn string_decisions_match_the_recorded_ones() {
    let cases = cases();
    for case in list(&cases, "urls") {
        let [raw, id, diagnostic] = row(case) else { panic!("row") };
        assert_eq!(extract_local_html_entry_id(text(raw)).as_deref(), id.as_str(), "{raw:?}");
        let blocked = BlockedTracker::default();
        blocked.record("X", text(raw), super::protocol::BlockReason::ExternalNetwork, None);
        assert_eq!(blocked.summary("x").recent[0].target, text(diagnostic), "{raw:?}");
    }
    let registered = |id: &str| id == "abc" || id == "def";
    for case in list(&cases, "frames") {
        let [target, current, allowed] = row(case) else { panic!("row") };
        let actual = is_allowed_subframe_navigation_url(text(target), registered, current.as_str());
        assert_eq!(Some(actual), allowed.as_bool(), "{target:?} from {current:?}");
    }
}

#[cfg(unix)]
#[test]
fn registry_files_read_and_rewrite_to_the_same_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let file = temp.path().join(HTML_REGISTRY_FILE);
    for case in list(&cases(), "registries") {
        let [input, error, written] = row(case) else { panic!("row") };
        fs::write(&file, text(input)).unwrap();
        match read_registry(temp.path()) {
            Err(message) => assert_eq!(Some(message), error.as_str(), "{input:?}"),
            Ok(entries) => {
                assert!(error.is_null(), "{input:?} should be refused");
                write_registry(temp.path(), &entries).unwrap();
                assert_eq!(fs::read_to_string(&file).unwrap(), text(written), "{input:?}");
                write_registry(temp.path(), &read_registry(temp.path()).unwrap()).unwrap();
                assert_eq!(fs::read_to_string(&file).unwrap(), text(written), "{input:?} reread");
            }
        }
    }
}

#[cfg(unix)]
#[derive(Default)]
struct Workspace(Cell<u8>);

#[cfg(unix)]
const NO_WORKSPACE: u8 = 0;
#[cfg(unix)]
const READY: u8 = 1;

#[cfg(unix)]
impl Workspace {
    fn mirror(&self) -> Result<Option<MirrorStatus>> {
        if self.0.get() == READY || self.0.get() == NO_WORKSPACE { Ok(None) } else { Err(AppError::internal("disk")) }
    }
}

#[cfg(unix)]
impl WorkspaceControl for Workspace {
    fn status(&self) -> Option<WorkspaceStatus> {
        (self.0.get() != NO_WORKSPACE).then(|| WorkspaceStatus {
            data_dir: "/data".into(),
            configured: true,
            workspace_id: "ws".into(),
            directory_ownership: "workbench".into(),
            mirror: None,
        })
    }

    fn rebuild_mirror(&self) -> Result<Option<MirrorStatus>> {
        self.mirror()
    }

    fn switch_mirror_dir(&self, _name: &str) -> Result<Option<MirrorStatus>> {
        // 生成器里没有工作区时两个动作都返回 null。
        self.mirror()
    }
}

#[cfg(unix)]
#[test]
fn api_answers_match_the_recorded_ones() {
    let cases = cases();
    let (_temp, root) = tree(&cases);
    let data = root.join("api-data");
    fs::create_dir(&data).unwrap();
    let registry = HtmlRegistry::default();
    registry.load(&data);
    let blocked = BlockedTracker::default();
    let workspace = Workspace::default();
    let root_text = root.to_str().unwrap();

    let mut ids: Vec<String> = Vec::new();
    for (step, case) in list(&cases, "api").iter().enumerate() {
        let real = |raw: &str, ids: &[String]| {
            ids.iter().enumerate().fold(raw.replace("$ROOT", root_text), |out, (index, id)| out.replace(&format!("$ID{index};"), id))
        };
        let stable = |raw: String, ids: &[String]| {
            let raw = ids.iter().enumerate().fold(raw, |out, (index, id)| out.replace(id, &format!("$ID{index};")));
            let mut parts = raw.split("\"at\":\"");
            let mut out = parts.next().unwrap().to_owned();
            for part in parts {
                let (_, rest) = part.split_once('"').unwrap();
                out = format!("{out}\"at\":\"$AT\"{rest}");
            }
            out.replace(root_text, "$ROOT")
        };
        match row(case) {
            [kind, mode] if text(kind) == "MODE" => workspace.0.set(match text(mode) {
                "none" => NO_WORKSPACE,
                "ready" => READY,
                _ => 2,
            }),
            [kind, expected] if text(kind) == "FILE" => {
                let written = fs::read_to_string(data.join(HTML_REGISTRY_FILE)).unwrap();
                assert_eq!(stable(written, &ids), text(expected), "step {step}");
            }
            [kind, url] if text(kind) == "SERVE" => {
                get(&registry, &blocked, &real(text(url), &ids));
            }
            [kind, path] if text(kind) == "RM" => fs::remove_file(real(text(path), &ids)).unwrap(),
            [method, path, body, status, expected] => {
                let url = format!("workbench://app{}", real(text(path), &ids));
                let body = body.as_str().map(|body| real(body, &ids)).unwrap_or_default();
                let mut request = request(text(method), &url, None, body.as_bytes());
                let response = handle(&mut request, &registry, &blocked, &workspace).unwrap();
                for view in registry.list().0 {
                    if !ids.contains(&view.entry.id) {
                        ids.push(view.entry.id);
                    }
                }
                let context = format!("step {step}: {method:?} {path:?} {body}");
                assert_eq!(f64::from(response.status), status.as_f64().unwrap(), "{context}");
                assert_eq!(response.headers, [("content-type", "application/json".into())], "{context}");
                assert_eq!(stable(body_text(response), &ids), text(expected), "{context}");
            }
            _ => panic!("step {step}"),
        }
    }
    assert_eq!(ids.len(), 4);
}

#[test]
fn names_sort_like_the_chinese_interface() {
    let cases = cases();
    let owned = |name| list(&cases, name).iter().map(|name| text(name).to_owned()).collect::<Vec<_>>();
    let mut names = owned("names");
    sort_names(&mut names);
    assert_eq!(names, owned("sorted"));
}

const SECRET: &str = "OUTSIDE_SECRET_DO_NOT_LEAK";

fn put(path: &Path, content: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

#[test]
fn an_entry_grants_only_what_its_mode_and_paths_allow() {
    let temp = tempfile::tempdir().unwrap();
    let root = real_path(temp.path()).unwrap();
    let page = root.join("page.html");
    put(&page, "page");
    put(&root.join("index.html"), "index");
    let text_of = |path: &Path| path.to_str().unwrap().to_owned();
    let entry = |kind, auth_mode, path: &Path| HtmlEntry {
        id: "entry".into(),
        kind,
        path: text_of(path),
        title: "t".into(),
        group: String::new(),
        favorite: false,
        auth_mode,
        allowed_files: vec![text_of(&root.join("index.html"))],
        assets_dir: None,
        allow_data_assets: false,
        allow_forms: false,
        legacy_auth_pending: false,
    };
    let status = |entry: &HtmlEntry, path: &str| {
        let url = format!("local-html://entry{path}");
        serve(&request("GET", &url, None, b""), |_| Some(entry.clone()), &BlockedTracker::default()).status
    };

    // 根路径只认网页本身，即使另外授权过 index.html。
    let granted = entry(EntryKind::File, AuthMode::CompanionAssets, &page);
    assert_eq!((status(&granted, "/"), status(&granted, "/index.html")), (403, 200));
    // 仅本文件模式下，清单里残留的授权不生效。
    assert_eq!(status(&entry(EntryKind::File, AuthMode::FileOnly, &page), "/index.html"), 403);
    // 清单被改成指向磁盘根目录时，整盘都不可读。
    let disk = page.ancestors().last().unwrap();
    let whole_disk = entry(EntryKind::Directory, AuthMode::Directory, disk);
    let page_url = format!("/{}", page.strip_prefix(disk).unwrap().display().to_string().replace('\\', "/"));
    assert_eq!(status(&whole_disk, &page_url), 404);
}

#[test]
fn a_stand_page_cannot_leave_what_was_registered() {
    let temp = tempfile::tempdir().unwrap();
    let root = real_path(temp.path()).unwrap();
    let (data, a, b, outside) = (root.join("data"), root.join("stand-a"), root.join("stand-b"), root.join("outside"));
    put(&root.join("outside-secret.txt"), SECRET);
    put(&outside.join("escape-allowed.css"), SECRET);
    for name in ["dashboard.html", "stamp.js", "assets/helper.js"] {
        put(&a.join(name), "ok");
    }
    put(&a.join("sibling.pdf"), SECRET);
    put(&a.join("data.json"), r#"{"secret":"SIBLING_SECRET"}"#);
    put(&a.join("caption.vtt"), "WEBVTT\n");
    put(&a.join("clip.mp4"), "0123456789ABCDEF");
    for name in [".env", "secret.txt", "tool.py", "db.sqlite", "README"] {
        put(&a.join(name), SECRET);
    }
    symlink(&root.join("outside-secret.txt"), &a.join("escape.txt"));
    symlink(&outside.join("escape-allowed.css"), &a.join("escape-allowed.css"));
    symlink(&outside, &a.join("escape-link-dir"));
    put(&b.join("plan.html"), "plan");

    // 旧清单：单文件收紧为只含自己，等用户确认。
    put(
        &data.join(HTML_REGISTRY_FILE),
        &format!(
            r#"{{"version":1,"entries":[{{"id":"legacy-entry-1","kind":"file","path":{},"title":"旧条目","group":"旧组","favorite":true}}]}}"#,
            js::to_json(a.join("dashboard.html").to_str().unwrap())
        ),
    );
    let legacy = read_registry(&data).unwrap();
    assert!(legacy.len() == 1 && legacy[0].auth_mode == AuthMode::FileOnly && legacy[0].legacy_auth_pending);
    put(&data.join(HTML_REGISTRY_FILE), "{ bad json");
    assert!(read_registry(&data).is_err());

    write_registry(&data, &[]).unwrap();
    let registry = HtmlRegistry::default();
    registry.load(&data);
    let add = |path: &Path, kind, title| {
        let path = path.to_str().unwrap();
        let input = NewEntry { path, kind: Some(kind), title, group: Some("考研"), favorite: true };
        registry.add(&input).unwrap().unwrap().entry
    };
    let first = add(&a.join("dashboard.html"), EntryKind::File, Some("驾驶舱")).id;
    let second = add(&b.join("plan.html"), EntryKind::File, None).id;
    assert_ne!(first, second);

    let blocked = BlockedTracker::default();
    let status = |id: &str, path: &str| {
        let (status, body) = get(&registry, &blocked, &format!("local-html://{id}{path}"));
        assert!(!body.contains(SECRET) && (status == 200 || !body.contains("SIBLING_SECRET")), "leaked on {path}");
        status
    };
    assert_eq!(get(&registry, &blocked, "local-html://nonexistent/index.html").0, 404);
    let post = request("POST", &format!("local-html://{first}/dashboard.html"), None, b"");
    assert_eq!(serve(&post, |id| registry.get(id), &blocked).status, 405);
    assert_eq!(status(&first, "/dashboard.html"), 200);
    for path in [
        "/stamp.js",
        "/sibling.pdf",
        "/plan.html",
        "/../outside-secret.html",
        "/%2e%2e/outside-secret.html",
        "/../outside-secret.txt",
        "/%2e%2e/outside-secret.txt",
        "/escape.txt",
        "/definitely-missing.txt",
        "/data.json",
    ] {
        assert_eq!(status(&first, path), 403, "{path}");
    }
    assert_eq!(status(&first, "/%2e%2e%2foutside-secret.txt"), 404);
    let counts = blocked.summary(&first).counts;
    assert!(counts.unauthorized_sibling >= 4 && counts.disallowed_extension >= 1);

    let files = ["stamp.js", "data.json", "caption.vtt", "clip.mp4"].map(|name| a.join(name).to_string_lossy().into_owned());
    let patch = AuthorizationPatch {
        mode: Some(AuthMode::CompanionAssets),
        allowed_files: Some(files.to_vec()),
        assets_dir: Some(Some(a.join("assets").to_string_lossy().into_owned())),
        ..Default::default()
    };
    registry.update_authorization(&first, patch).unwrap().unwrap();
    for path in ["/stamp.js", "/assets/helper.js", "/data.json", "/caption.vtt"] {
        assert_eq!(status(&first, path), 200, "{path}");
    }
    let captions = serve(&request("GET", &format!("local-html://{first}/caption.vtt"), None, b""), |id| registry.get(id), &blocked);
    let kind = &captions.headers.iter().find(|(name, _)| *name == "content-type").unwrap().1;
    assert!(kind.starts_with("text/vtt"), "字幕类型不对时播放器不加载：{kind}");
    assert_eq!(status(&first, "/sibling.pdf"), 403);
    let ranged = |range| {
        let response = serve(&request("GET", &format!("local-html://{first}/clip.mp4"), Some(range), b""), |id| registry.get(id), &blocked);
        let content_range = response.headers.iter().find(|(name, _)| *name == "content-range").unwrap().1.clone();
        (response.status, content_range, body_text(response))
    };
    assert_eq!(ranged("bytes=2-6"), (206, "bytes 2-6/16".into(), "23456".into()));
    assert_eq!(ranged("bytes=99-120").0, 416);

    // 目录条目：链接不能带出目录，只有白名单后缀可读。
    let directory = add(&a, EntryKind::Directory, None).id;
    for path in ["/dashboard.html", "/stamp.js", "/assets/helper.js"] {
        assert_eq!(status(&directory, path), 200, "{path}");
    }
    for path in ["/escape-link-dir/escape-allowed.css", "/escape-allowed.css"] {
        assert_eq!(status(&directory, path), 404, "{path}");
    }
    for path in ["/.env", "/secret.txt", "/data.json", "/tool.py", "/db.sqlite", "/README", "/missing-file.txt"] {
        assert_eq!(status(&directory, path), 403, "{path}");
    }

    let plan = b.join("plan.html");
    let plan = plan.to_str().unwrap();
    assert_eq!(registry.relocate(&first, plan, false).unwrap().unwrap_err().code, "CONFIRM_REQUIRED");
    let moved = registry.relocate(&first, plan, true).unwrap().unwrap().entry;
    assert_eq!((moved.id.as_str(), moved.title.as_str(), moved.group.as_str(), moved.favorite), (first.as_str(), "驾驶舱", "考研", true));
    assert!(moved.auth_mode == AuthMode::FileOnly && moved.allowed_files.is_empty() && moved.assets_dir.is_none());

    let known = |id: &str| registry.get(id).is_some();
    let from = format!("local-html://{first}/dashboard.html");
    let allowed = |target: &str, current| is_allowed_subframe_navigation_url(target, known, current);
    assert!(allowed("about:blank", None) && allowed(&from, None));
    for target in ["local-html://unknown/x.html", "workbench://app/", "https://evil.example/"] {
        assert!(!allowed(target, None), "{target}");
    }
    assert!(allowed(&format!("local-html://{first}/stamp.js"), Some(&from)));
    assert!(!allowed(&format!("local-html://{second}/plan.html"), Some(&from)));
}

#[test]
fn concurrent_writes_leave_one_whole_file() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("data");
    std::thread::scope(|scope| {
        for _ in 0..16 {
            scope.spawn(|| write_registry(&dir, &[]).unwrap());
        }
    });
    assert_eq!(fs::read_to_string(dir.join(HTML_REGISTRY_FILE)).unwrap(), "{\n  \"version\": 2,\n  \"entries\": []\n}\n");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
}

#[test]
fn an_unwritable_registry_keeps_the_old_list() {
    let temp = tempfile::tempdir().unwrap();
    let data = temp.path().join("data");
    let page = temp.path().join("a.html");
    fs::write(&page, "a").unwrap();
    let registry = HtmlRegistry::default();
    let input = NewEntry { path: page.to_str().unwrap(), kind: None, title: None, group: None, favorite: false };
    assert!(registry.add(&input).is_err(), "nothing loaded yet");
    registry.load(&data);
    // 清单位置被目录占住，写不进去。
    fs::create_dir_all(data.join(HTML_REGISTRY_FILE)).unwrap();
    assert!(registry.add(&input).is_err());
    assert!(registry.list().0.is_empty());
}
