//! 下载先存成临时文件，存好后再问放到哪里。
//!
//! Windows 不允许在浏览器组件的回调里等用户选位置，所以不能在下载开始时问。

use parking_lot::Mutex;
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use workbench_core::js::random_uuid;
use workbench_core::runtime::verified_copy::rename_settled;

pub struct Downloads {
    dir: PathBuf,
    /// 临时文件名和建议的文件名。不按整个路径找，系统交回来的写法可能不同。
    names: Mutex<HashMap<OsString, String>>,
    /// 同时下载几个文件时，一个一个问。
    asking: Mutex<()>,
    /// 正在放到选好的位置。退出要等它做完。
    placing: Mutex<()>,
}

impl Downloads {
    /// 上次没来得及处理的临时文件在这里清掉。
    pub fn new(dir: PathBuf) -> Self {
        // 第一次启动时还没有这个文件夹；删不掉也只是多占空间。
        let _ = std::fs::remove_dir_all(&dir);
        Self { dir, names: Mutex::default(), asking: Mutex::default(), placing: Mutex::default() }
    }

    /// 下载开始，把位置换成临时文件。返回是否继续下载。
    pub fn begin(&self, path: &mut PathBuf) -> bool {
        if std::fs::create_dir_all(&self.dir).is_err() {
            return false;
        }
        let name = path.file_name().unwrap_or(OsStr::new("下载")).to_string_lossy().into_owned();
        let id = random_uuid();
        *path = self.dir.join(&id);
        self.names.lock().insert(id.into(), name);
        true
    }

    /// 下载完成。`choose` 按建议的文件名问保存位置，没有选就不留文件。
    pub fn finish(&self, file: &Path, choose: impl FnOnce(&str) -> Option<PathBuf>) -> Result<(), String> {
        let Some(name) = file.file_name().and_then(|id| self.names.lock().remove(id)) else {
            return Err("找不到下载好的文件。".into());
        };
        let _one = self.asking.lock();
        let target = choose(&name);
        let _placing = self.placing.lock();
        let placed = target.map_or(Ok(()), |target| place(file, &target));
        // 删不掉时下次启动再清。
        let _ = std::fs::remove_file(file);
        placed
    }

    /// 等正在保存的文件放好。
    pub fn settle(&self) {
        drop(self.placing.lock());
    }
}

/// 先在目标旁边写完整，再换上去。中途失败时原来的同名文件还在。
fn place(file: &Path, target: &Path) -> Result<(), String> {
    let draft = target.with_file_name(format!(".{}.tmp", random_uuid()));
    let placed = std::fs::copy(file, &draft)
        .map_err(|error| error.to_string())
        .and_then(|_| rename_settled(&draft, target).map_err(|error| error.to_string()));
    if placed.is_err() {
        let _ = std::fs::remove_file(&draft);
    }
    placed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn started(root: &Path) -> (Downloads, PathBuf) {
        let downloads = Downloads::new(root.join("临时"));
        let mut file = root.join("下载/笔记.md");
        assert!(downloads.begin(&mut file));
        assert_eq!(file.parent(), Some(root.join("临时").as_path()));
        std::fs::write(&file, "新内容").unwrap();
        (downloads, file)
    }

    #[test]
    fn a_download_goes_where_the_user_says() {
        let root = tempfile::tempdir().unwrap();
        let (downloads, file) = started(root.path());
        let target = root.path().join("选好的.md");
        std::fs::write(&target, "旧内容").unwrap();
        downloads
            .finish(&file, |name| {
                assert_eq!(name, "笔记.md");
                Some(target.clone())
            })
            .unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "新内容");
        assert!(!file.exists());
        assert!(downloads.finish(&file, |_| panic!("不该再问一次")).is_err());
    }

    #[test]
    fn cancelling_leaves_nothing() {
        let root = tempfile::tempdir().unwrap();
        let (downloads, file) = started(root.path());
        downloads.finish(&file, |_| None).unwrap();
        assert!(!file.exists());
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_failed_save_keeps_the_old_file() {
        let root = tempfile::tempdir().unwrap();
        let (downloads, file) = started(root.path());
        // 目标是个非空文件夹，换不上去。
        let target = root.path().join("占用");
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("旧.md"), "旧内容").unwrap();
        assert!(downloads.finish(&file, |_| Some(target.clone())).is_err());
        assert_eq!(std::fs::read_to_string(target.join("旧.md")).unwrap(), "旧内容");
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 2);
    }

    #[test]
    fn leftovers_are_cleared_at_start() {
        let root = tempfile::tempdir().unwrap();
        let (_, file) = started(root.path());
        Downloads::new(root.path().join("临时"));
        assert!(!file.exists());
    }
}
