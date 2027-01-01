//! 工作区锁、元数据和目录归属。
#![allow(clippy::unwrap_used)]

use std::fs;
use std::path::Path;
use workbench_core::runtime::workspace_lock::{Acquire, WORKSPACE_LOCK_FILE, WorkspaceLock, acquire_workspace_lock};
use workbench_core::runtime::workspace_meta::{
    DirectoryOwnership, MetaState, ensure_workspace_metadata, inspect_workspace_directory, is_valid_mirror_dir_name,
    set_workspace_mirror_dir,
};

fn acquired(dir: &Path) -> Option<WorkspaceLock> {
    match acquire_workspace_lock(dir, None).unwrap() {
        Acquire::Acquired(lock) => Some(lock),
        Acquire::Locked { .. } => None,
    }
}

fn lock_text(pid: u32, host: &str, heartbeat: &str) -> String {
    format!(r#"{{"version":1,"pid":{pid},"instanceId":"other","hostname":"{host}","startedAt":"{heartbeat}","heartbeatAt":"{heartbeat}"}}"#)
}

#[test]
fn only_one_holder_and_release_removes_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(WORKSPACE_LOCK_FILE);
    let lock = acquired(dir.path()).unwrap();
    let text = fs::read_to_string(&path).unwrap();
    let info = lock.info();
    assert!(text.starts_with(&format!(r#"{{"version":1,"pid":{},"instanceId":"{}","hostname":""#, std::process::id(), info.instance_id)));
    assert!(text.ends_with(&format!(r#""startedAt":"{0}","heartbeatAt":"{0}"}}"#, info.started_at)));
    assert!(acquired(dir.path()).is_none());
    lock.release().unwrap();
    assert!(!path.exists());
    drop(acquired(dir.path()).unwrap());
    assert!(!path.exists());
}

#[test]
fn breaks_stale_locks_only() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(WORKSPACE_LOCK_FILE);
    let host = gethostname::gethostname().into_string().unwrap();
    let recent = workbench_core::js::iso_time(workbench_core::js::now_ms());

    // 别的电脑：按心跳时间判断。
    fs::write(&path, lock_text(1, "another-computer", &recent)).unwrap();
    assert!(acquired(dir.path()).is_none());
    fs::write(&path, lock_text(1, "another-computer", "2020-01-01T00:00:00.000Z")).unwrap();
    assert!(acquired(dir.path()).is_some());

    // 本机：按进程是否还在判断，心跳再旧也算持有。
    fs::write(&path, lock_text(std::process::id(), &host, "2020-01-01T00:00:00.000Z")).unwrap();
    assert!(acquired(dir.path()).is_none());
    let mut child = std::process::Command::new(if cfg!(windows) { "cmd" } else { "true" }).spawn().unwrap();
    child.wait().unwrap();
    fs::write(&path, lock_text(child.id(), &host, &recent)).unwrap();
    assert!(acquired(dir.path()).is_some());

    // 刚写了一半的锁不抢。
    fs::write(&path, "{\"version\":1").unwrap();
    assert!(acquired(dir.path()).is_none());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn creates_metadata_once_and_keeps_unknown_fields() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    assert_eq!(inspect_workspace_directory(&data).unwrap().ownership, DirectoryOwnership::Empty);
    let (first, created) = ensure_workspace_metadata(&data).unwrap();
    assert!(created);
    let file = data.join("workbench-workspace.json");
    let text = fs::read_to_string(&file).unwrap();
    assert!(text.starts_with("{\n  \"version\": 1,\n  \"appName\": \"learning-workbench\",\n  \"workspaceId\": \""));
    assert!(text.ends_with("\"\n}\n"));
    assert_eq!(ensure_workspace_metadata(&data).unwrap(), (first.clone(), false));

    fs::write(&file, text.replace("\n}\n", ",\n  \"future\": [1, {}]\n}\n")).unwrap();
    set_workspace_mirror_dir(&data, "笔记").unwrap();
    let changed = fs::read_to_string(&file).unwrap();
    assert!(changed.ends_with(",\n  \"future\": [\n    1,\n    {}\n  ],\n  \"mirrorDir\": \"笔记\"\n}\n"), "{changed}");
}

#[test]
fn refuses_newer_and_damaged_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("workbench-workspace.json");
    fs::write(&file, r#"{"version":2,"appName":"learning-workbench"}"#).unwrap();
    let error = ensure_workspace_metadata(dir.path()).unwrap_err();
    assert_eq!(error.code(), Some("VERSION_TOO_NEW"));
    assert_eq!(error.to_string(), "工作区格式版本高于当前程序支持的版本：2");
    for damaged in ["{", "\u{feff}{}", r#"{"version":1,"appName":"other"}"#] {
        fs::write(&file, damaged).unwrap();
        let inspection = inspect_workspace_directory(dir.path()).unwrap();
        assert_eq!(inspection.meta, MetaState::Corrupt, "{damaged}");
        assert_eq!(inspection.ownership, DirectoryOwnership::StrangerNonEmpty);
        assert_eq!(ensure_workspace_metadata(dir.path()).unwrap_err().to_string(), "工作区元数据损坏或来自其他应用，已保留原文件");
        assert_eq!(fs::read_to_string(&file).unwrap(), damaged);
    }
}

#[test]
fn mirror_dir_names_stay_inside_one_folder() {
    for name in ["mirror", "我的笔记", "con1", "com10", "a b"] {
        assert!(is_valid_mirror_dir_name(name), "{name}");
    }
    for name in ["", " a", "a ", ".a", "a.", "a..b", "a/b", "a\\b", "a:b", "a\u{1}", "CON", "nul.txt", "Lpt1 .md", "com¹"] {
        assert!(!is_valid_mirror_dir_name(name), "{name}");
    }
}
