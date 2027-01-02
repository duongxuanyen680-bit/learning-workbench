//! 数据目录指针：`desktop-settings.json` 记着资料放在哪里，以及把资料搬到新目录。

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::Serialize;
use workbench_core::error::io_code;
use workbench_core::js::{self, Value};
use workbench_core::runtime::data_files::{ATTACHMENTS_DIR, DATABASE_FILE, RESTORE_REPORT_FILE, SETTINGS_FILES};
use workbench_core::runtime::paths::{absolute, compare_key, is_inside, real_path};
use workbench_core::runtime::verified_copy::{
    assert_free_space, copy_verified, create_staging, remove_stale_staging, remove_tree, rename_settled,
};
use workbench_core::runtime::workspace_files::{FileIo, replace_file};
use workbench_core::{AppError, Result};

const DESKTOP_SETTINGS_FILE: &str = "desktop-settings.json";
const MIGRATE_STAGING: &str = ".workbench-migrate-";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Problem {
    CorruptSettings,
    MissingOffline,
    PermissionDenied,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DataDir {
    /// 还没有设置文件，用默认目录。
    FirstLaunch(PathBuf),
    Ready {
        data_dir: PathBuf,
        configured_path: PathBuf,
    },
    /// 设置损坏时没有 `configured_path`。设置文件原样保留。
    Unusable {
        problem: Problem,
        configured_path: Option<PathBuf>,
        message: &'static str,
    },
}

#[cfg(unix)]
fn check_access(dir: &Path) -> std::io::Result<()> {
    use rustix::fs::{Access, access};
    Ok(access(dir, Access::READ_OK | Access::WRITE_OK | Access::EXEC_OK)?)
}

/// Windows 对目录没有单独的读写检查。
#[cfg(not(unix))]
fn check_access(_dir: &Path) -> std::io::Result<()> {
    Ok(())
}

/// 现在能读写的目录给出真实路径，否则说明原因。
fn usable_directory(path: &Path) -> std::result::Result<PathBuf, (Problem, &'static str)> {
    let checked = real_path(path).and_then(|real| {
        if !fs::metadata(&real)?.is_dir() {
            return Ok(None);
        }
        check_access(&real)?;
        Ok(Some(real))
    });
    match checked {
        Ok(Some(real)) => Ok(real),
        Ok(None) => Err((Problem::MissingOffline, "配置的指针不是一个目录")),
        Err(error) => Err(match io_code(&error) {
            Some("EACCES" | "EPERM" | "EROFS") => (Problem::PermissionDenied, "没有该数据目录的读写权限"),
            Some("ENOENT" | "ENOTDIR" | "ENODEV") => (Problem::MissingOffline, "数据目录不存在或所在磁盘离线"),
            _ => (Problem::MissingOffline, "无法访问该数据目录"),
        }),
    }
}

/// 非空的绝对路径，且指向当前可读写的已有目录时给出真实路径。
pub fn validate_data_dir(candidate: &str) -> Option<PathBuf> {
    if js::trim(candidate).is_empty() || !Path::new(candidate).has_root() {
        return None;
    }
    usable_directory(&absolute(Path::new(candidate)).ok()?).ok()
}

/// 只读检查指针。仅在没有设置文件时使用默认目录。
pub fn inspect_data_dir(user_data_dir: &Path) -> DataDir {
    let corrupt = |message| DataDir::Unusable { problem: Problem::CorruptSettings, configured_path: None, message };
    let bytes = match fs::read(user_data_dir.join(DESKTOP_SETTINGS_FILE)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return DataDir::FirstLaunch(absolute(user_data_dir).unwrap_or_else(|_| user_data_dir.to_owned()));
        }
        Err(_) => return corrupt("无法读取数据目录设置"),
    };
    let settings = js::parse_json(&String::from_utf8_lossy(&bytes));
    let stored = settings.as_ref().and_then(|settings| settings.get("dataDir")).and_then(Value::as_str);
    let Some(stored) = stored.filter(|path| !js::trim(path).is_empty() && Path::new(path).has_root()) else {
        return corrupt("数据目录设置损坏或路径无效");
    };
    let configured_path = absolute(Path::new(stored)).unwrap_or_else(|_| stored.into());
    match usable_directory(&configured_path) {
        Ok(data_dir) => DataDir::Ready { data_dir, configured_path },
        Err((problem, message)) => DataDir::Unusable { problem, configured_path: Some(configured_path), message },
    }
}

/// 原子写入指针。
pub fn write_data_dir(user_data_dir: &Path, data_dir: &Path) -> Result<()> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Settings<'a> {
        data_dir: std::borrow::Cow<'a, str>,
    }
    fs::create_dir_all(user_data_dir)?;
    let text = js::to_json_pretty(&Settings { data_dir: data_dir.to_string_lossy() });
    replace_file(&user_data_dir.join(DESKTOP_SETTINGS_FILE), format!("{text}\n").as_bytes())
}

fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// 附件的相对路径和大小。没写完的临时文件不属于资料，不复制。
fn list_attachments(root: &Path, prefix: &str, found: &mut Vec<(String, u64)>) -> Result<()> {
    let mut entries = fs::read_dir(root.join(prefix))?.collect::<std::io::Result<Vec<_>>>()?;
    entries.sort_by_key(fs::DirEntry::file_name);
    for entry in entries {
        let name = entry.file_name();
        let name = name.to_str().ok_or_else(|| AppError::internal("附件文件名无法读取"))?;
        let path = format!("{prefix}/{name}");
        let kind = entry.file_type()?;
        if kind.is_dir() {
            list_attachments(root, &path, found)?;
        } else if !kind.is_file() {
            return Err(AppError::internal("附件目录包含链接或特殊文件，无法安全复制"));
        } else if !name.starts_with(".tmp-") {
            found.push((path, entry.metadata()?.len()));
        }
    }
    Ok(())
}

fn occupied(name: &str) -> AppError {
    AppError::internal(format!("目标目录已存在 {name}"))
}

/// 一次搬移：先在目标目录的暂存处复制并核对，全部通过后才就位。
struct Migration<'a> {
    from: &'a Path,
    to: &'a Path,
    io: &'a dyn FileIo,
    staging: Option<PathBuf>,
    /// 已经就位的条目，失败时撤走。
    placed: Vec<PathBuf>,
}

impl Migration<'_> {
    /// 返回搬过去的顶层名字。数据库排在最后，最后就位。
    fn run(&mut self) -> Result<Vec<&'static str>> {
        let log = match fs::metadata(self.from.join(format!("{DATABASE_FILE}-wal"))) {
            Err(error) if error.kind() == ErrorKind::NotFound => 0,
            meta => meta?.len(),
        };
        if log > 0 {
            return Err(AppError::internal("数据库还有未合并的日志，请重新打开工作台后再试"));
        }
        let mut files: Vec<(String, u64)> = Vec::new();
        let mut tops = Vec::new();
        for name in SETTINGS_FILES.into_iter().chain([RESTORE_REPORT_FILE]) {
            if exists(&self.from.join(name)) {
                files.push((name.to_owned(), fs::metadata(self.from.join(name))?.len()));
                tops.push(name);
            }
        }
        if exists(&self.from.join(ATTACHMENTS_DIR)) {
            list_attachments(self.from, ATTACHMENTS_DIR, &mut files)?;
            tops.push(ATTACHMENTS_DIR);
        }
        if exists(&self.from.join(DATABASE_FILE)) {
            files.push((DATABASE_FILE.to_owned(), fs::metadata(self.from.join(DATABASE_FILE))?.len()));
            tops.push(DATABASE_FILE);
        }
        if let Some(name) = tops.iter().find(|name| exists(&self.to.join(name))) {
            return Err(occupied(name));
        }
        remove_stale_staging(self.to, MIGRATE_STAGING, "migrate")?;
        assert_free_space(self.io, self.to, files.iter().map(|(_, size)| size).sum())?;
        let staging = self.staging.insert(create_staging(self.to, MIGRATE_STAGING, "migrate")?);
        let data = staging.join("data");
        fs::create_dir(&data)?;
        if tops.contains(&ATTACHMENTS_DIR) {
            fs::create_dir(data.join(ATTACHMENTS_DIR))?;
        }
        for (path, _) in &files {
            copy_verified(&self.from.join(path), &data.join(path), None)?;
            self.io.after_file(path)?;
        }
        for name in &tops {
            let target = self.to.join(name);
            if exists(&target) {
                return Err(occupied(name));
            }
            rename_settled(&data.join(name), &target)?;
            self.placed.push(target);
        }
        Ok(tops)
    }
}

/// 把数据目录里的持久化文件复制到新目录，原目录不动。调用前先关掉数据库。
/// 成功时给出搬过去的名字；失败时目标目录里不留下任何本次的内容，给出可以显示的原因。
pub fn migrate_data_dir(from: &str, to: &str, io: &dyn FileIo) -> std::result::Result<Vec<&'static str>, String> {
    let usable = |dir| usable_directory(Path::new(dir)).ok();
    let (Some(from), Some(to)) = (usable(from), usable(to)) else {
        return Err("所选位置不是可用的目录".into());
    };
    if compare_key(&from) == compare_key(&to) {
        return Err("目标目录与当前数据目录相同".into());
    }
    if is_inside(&from, &to) {
        return Err("不能迁移到当前数据目录的子目录".into());
    }
    if is_inside(&to, &from) {
        return Err("不能迁移到当前数据目录的上级目录".into());
    }
    if exists(&to.join(DATABASE_FILE)) {
        return Err(format!("目标目录已存在工作台数据（{DATABASE_FILE}），请选择空目录或仅切换目录"));
    }
    let mut migration = Migration { from: &from, to: &to, io, staging: None, placed: Vec::new() };
    let outcome = migration.run();
    if outcome.is_err() {
        for path in migration.placed.iter().rev() {
            let _ = remove_tree(path);
        }
    }
    // 删不掉的暂存目录带着登记，下次搬移时清理。
    if let Some(staging) = &migration.staging {
        let _ = remove_tree(staging);
    }
    outcome.map_err(|error| format!("迁移数据失败：{error}"))
}

#[cfg(test)]
mod tests {
    use workbench_core::runtime::workspace_files::RealIo;

    use super::*;

    fn text(path: &Path) -> &str {
        path.to_str().unwrap()
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }

    fn problem(found: DataDir) -> (Problem, Option<PathBuf>) {
        match found {
            DataDir::Unusable { problem, configured_path, .. } => (problem, configured_path),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn inspects_the_pointer_without_touching_it() {
        let temp = tempfile::tempdir().unwrap();
        let (user, other) = (real_path(temp.path()).unwrap().join("user"), real_path(temp.path()).unwrap().join("other"));
        fs::create_dir(&user).unwrap();
        fs::create_dir(&other).unwrap();
        assert_eq!(inspect_data_dir(&user), DataDir::FirstLaunch(user.clone()));

        write_data_dir(&user, &other).unwrap();
        let settings = user.join(DESKTOP_SETTINGS_FILE);
        assert_eq!(fs::read_to_string(&settings).unwrap(), format!("{{\n  \"dataDir\": {}\n}}\n", js::to_json(text(&other))));
        assert_eq!(inspect_data_dir(&user), DataDir::Ready { data_dir: other.clone(), configured_path: other.clone() });

        for broken in ["{ not json", r#"{"dataDir":"relative/dir"}"#, r#"{"dataDir":"  "}"#, r#"{"dataDir":5}"#, "[]", "null"] {
            fs::write(&settings, broken).unwrap();
            assert_eq!(problem(inspect_data_dir(&user)), (Problem::CorruptSettings, None), "{broken}");
            assert_eq!(fs::read_to_string(&settings).unwrap(), broken);
        }
        let missing = user.join("missing");
        write_data_dir(&user, &missing).unwrap();
        assert_eq!(problem(inspect_data_dir(&user)), (Problem::MissingOffline, Some(missing)));

        let plain = user.join("plain.txt");
        fs::write(&plain, "x").unwrap();
        write_data_dir(&user, &plain).unwrap();
        assert_eq!(problem(inspect_data_dir(&user)).0, Problem::MissingOffline);
        for bad in [text(&plain), "", "   ", "relative"] {
            assert_eq!(validate_data_dir(bad), None, "{bad}");
        }
        assert_eq!(validate_data_dir(text(&other)), Some(other));
    }

    #[test]
    fn concurrent_writes_leave_one_whole_pointer_and_no_temporary_file() {
        let temp = tempfile::tempdir().unwrap();
        let user = real_path(temp.path()).unwrap();
        // 长短不一，两次写入混在一起时文件解析不出来。
        let targets: Vec<PathBuf> = (0..16).map(|i| user.join("x".repeat(1 + i * 7))).collect();
        let start = std::sync::Barrier::new(targets.len());
        std::thread::scope(|scope| {
            for target in &targets {
                let (user, start) = (&user, &start);
                scope.spawn(move || {
                    start.wait();
                    write_data_dir(user, target).unwrap();
                });
            }
        });
        let stored = js::parse_json(&fs::read_to_string(user.join(DESKTOP_SETTINGS_FILE)).unwrap()).unwrap();
        let chosen = stored.get("dataDir").and_then(Value::as_str).unwrap();
        assert!(targets.iter().any(|target| text(target) == chosen), "{chosen}");
        assert_eq!(names(&user), [DESKTOP_SETTINGS_FILE]);
    }

    #[cfg(unix)]
    #[test]
    fn settings_match_the_recorded_files() {
        let cases = js::parse_json(include_str!("data_dir_cases.json")).unwrap();
        let list = |key| cases.get(key).and_then(Value::as_array).unwrap();
        let temp = tempfile::tempdir().unwrap();
        let user = temp.path();
        for case in list("written") {
            let data_dir = case.get("dataDir").and_then(Value::as_str).unwrap();
            write_data_dir(user, Path::new(data_dir)).unwrap();
            let text = fs::read_to_string(user.join(DESKTOP_SETTINGS_FILE)).unwrap();
            assert_eq!(Some(text.as_str()), case.get("text").and_then(Value::as_str));
        }
        for case in list("inspected") {
            let stored = case.get("text").and_then(Value::as_str).unwrap();
            fs::write(user.join(DESKTOP_SETTINGS_FILE), stored).unwrap();
            let (problem, configured, message) = match inspect_data_dir(user) {
                DataDir::Unusable { problem, configured_path, message } => (problem, configured_path, message),
                other => panic!("{stored}: {other:?}"),
            };
            assert_eq!(Some(js::to_json(&problem).trim_matches('"')), case.get("status").and_then(Value::as_str), "{stored}");
            assert_eq!(configured.as_deref().map(text), case.get("configuredPath").and_then(Value::as_str), "{stored}");
            assert_eq!(Some(message), case.get("message").and_then(Value::as_str), "{stored}");
        }
    }

    /// 源目录里有数据库、附件、没写完的临时文件和一份网页登记。
    fn library() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let root = real_path(temp.path()).unwrap();
        let (from, to) = (root.join("from"), root.join("to"));
        fs::create_dir_all(from.join("blobs/u")).unwrap();
        fs::create_dir(&to).unwrap();
        fs::write(from.join(DATABASE_FILE), "SQLITE_DATA").unwrap();
        fs::write(from.join("blobs/u/a.bin"), "BLOB_DATA").unwrap();
        fs::write(from.join("blobs/u/.tmp-half"), "half").unwrap();
        fs::write(from.join("html-registry.json"), r#"{"version":1,"entries":[]}"#).unwrap();
        fs::write(to.join("mine.txt"), "保留").unwrap();
        (temp, from, to)
    }

    #[test]
    fn refuses_unsafe_targets() {
        let (_temp, from, to) = library();
        let child = from.join("child");
        fs::create_dir(&child).unwrap();
        let refused = |a: &Path, b: &Path| migrate_data_dir(text(a), text(b), &RealIo).unwrap_err();
        assert_eq!(refused(&from, &from), "目标目录与当前数据目录相同");
        assert_eq!(refused(&from, &child), "不能迁移到当前数据目录的子目录");
        assert_eq!(refused(&child, &from), "不能迁移到当前数据目录的上级目录");
        assert_eq!(refused(&from, &from.join("absent")), "所选位置不是可用的目录");
        fs::write(to.join(DATABASE_FILE), "EXISTING").unwrap();
        assert!(refused(&from, &to).contains(DATABASE_FILE));
        assert_eq!(fs::read_to_string(to.join(DATABASE_FILE)).unwrap(), "EXISTING");
        fs::remove_file(to.join(DATABASE_FILE)).unwrap();
        fs::create_dir(to.join("blobs")).unwrap();
        assert_eq!(refused(&from, &to), "迁移数据失败：目标目录已存在 blobs");
        assert_eq!(names(&to), ["blobs", "mine.txt"]);
    }

    struct Full;

    impl FileIo for Full {
        fn free_bytes(&self, _: &Path) -> std::io::Result<u64> {
            Ok(0)
        }
    }

    /// 复制到指定文件后中断。
    struct Stop(&'static str);

    impl FileIo for Stop {
        fn after_file(&self, path: &str) -> Result<()> {
            if path == self.0 { Err(AppError::internal("中断")) } else { Ok(()) }
        }
    }

    #[test]
    fn a_failed_copy_leaves_nothing_behind() {
        let (_temp, from, to) = library();
        let run = |io: &dyn FileIo| migrate_data_dir(text(&from), text(&to), io);
        assert!(run(&Full).unwrap_err().contains("空间不足"));
        for stop in ["html-registry.json", "blobs/u/a.bin", DATABASE_FILE] {
            assert_eq!(run(&Stop(stop)).unwrap_err(), "迁移数据失败：中断");
            assert_eq!(names(&to), ["mine.txt"]);
        }
        fs::write(from.join("workbench.sqlite-wal"), "pending").unwrap();
        assert!(run(&RealIo).unwrap_err().contains("未合并的日志"));
        fs::remove_file(from.join("workbench.sqlite-wal")).unwrap();

        assert_eq!(run(&RealIo).unwrap(), ["html-registry.json", "blobs", DATABASE_FILE]);
        assert_eq!(names(&to), ["blobs", "html-registry.json", "mine.txt", DATABASE_FILE]);
        assert_eq!(names(&to.join("blobs/u")), ["a.bin"]);
        assert_eq!(fs::read_to_string(to.join("blobs/u/a.bin")).unwrap(), "BLOB_DATA");
        assert_eq!(fs::read_to_string(to.join(DATABASE_FILE)).unwrap(), "SQLITE_DATA");
        assert!(from.join(DATABASE_FILE).exists());
    }

    /// 改名到数据库时失败，已经就位的附件和设置要撤走。
    #[cfg(unix)]
    #[test]
    fn a_failed_placement_takes_back_what_it_placed() {
        struct Blocker(PathBuf);
        impl FileIo for Blocker {
            fn after_file(&self, path: &str) -> Result<()> {
                if path == DATABASE_FILE {
                    fs::create_dir(self.0.join(DATABASE_FILE))?;
                }
                Ok(())
            }
        }
        let (_temp, from, to) = library();
        let error = migrate_data_dir(text(&from), text(&to), &Blocker(to.clone())).unwrap_err();
        assert_eq!(error, format!("迁移数据失败：目标目录已存在 {DATABASE_FILE}"));
        assert_eq!(names(&to), ["mine.txt", DATABASE_FILE]);
    }
}
