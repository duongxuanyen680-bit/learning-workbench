//! 系统对话框和交给其他程序打开的东西。
//!
//! 自动测试点不了系统对话框。开发版里设了 `WORKBENCH_TEST_DESK` 时，答案从那个目录里的文件读：
//! - `picks`：每行是一次选择的路径，用掉一行少一行。空行或没有了算取消。
//! - `confirm`：确认框的说明里有这段文字才同意。没有这个文件算拒绝。
//! - `opened`：本来要交给其他程序打开的文件和网址，每行一个。
//!
//! 发布版里没有这些代码，设了变量也没有用。

use std::path::{Path, PathBuf};

#[cfg(debug_assertions)]
mod desk {
    use std::io::Write;
    use std::path::PathBuf;

    fn file(name: &str) -> Option<PathBuf> {
        Some(PathBuf::from(std::env::var_os("WORKBENCH_TEST_DESK")?).join(name))
    }

    /// 没有在测试时为空，这时要问用户。
    pub fn pick() -> Option<Option<PathBuf>> {
        let file = file("picks")?;
        let text = std::fs::read_to_string(&file).unwrap_or_default();
        let (next, rest) = text.split_once('\n').unwrap_or((&text, ""));
        // 写不回去就会重复给同一个答案，宁可算取消。
        let taken = std::fs::write(&file, rest).is_ok() && !next.is_empty();
        Some(taken.then(|| next.into()))
    }

    pub fn confirm(detail: &str) -> Option<bool> {
        let wanted = std::fs::read_to_string(file("confirm")?);
        Some(wanted.is_ok_and(|wanted| detail.contains(&wanted)))
    }

    pub fn open(target: &str) -> bool {
        let Some(file) = file("opened") else { return false };
        let log = std::fs::OpenOptions::new().create(true).append(true).open(file);
        log.is_ok_and(|mut log| writeln!(log, "{target}").is_ok())
    }
}

#[cfg(not(debug_assertions))]
mod desk {
    use std::path::PathBuf;

    pub const fn pick() -> Option<Option<PathBuf>> {
        None
    }
    pub const fn confirm(_detail: &str) -> Option<bool> {
        None
    }
    pub const fn open(_target: &str) -> bool {
        false
    }
}

pub use desk::confirm;

/// 选文件或文件夹的系统对话框。
pub struct Picker(pub rfd::FileDialog);

impl Picker {
    pub fn title(self, title: &str) -> Self {
        Self(self.0.set_title(title))
    }

    pub fn filter(self, name: &str, kinds: &[&str]) -> Self {
        Self(self.0.add_filter(name, kinds))
    }

    pub fn folder(self) -> Option<PathBuf> {
        desk::pick().unwrap_or_else(|| self.0.pick_folder())
    }

    pub fn file(self) -> Option<PathBuf> {
        desk::pick().unwrap_or_else(|| self.0.pick_file())
    }

    pub fn files(self) -> Option<Vec<PathBuf>> {
        desk::pick().map_or_else(|| self.0.pick_files(), |picked| picked.map(|file| vec![file]))
    }
}

/// 用默认程序打开网址或文件夹。
pub fn open(target: impl AsRef<std::ffi::OsStr>) -> Result<(), opener::OpenError> {
    if desk::open(&target.as_ref().to_string_lossy()) { Ok(()) } else { opener::open(target) }
}

/// 在文件管理器里选中。
pub fn reveal(path: &Path) -> Result<(), opener::OpenError> {
    if desk::open(&path.to_string_lossy()) { Ok(()) } else { opener::reveal(path) }
}
