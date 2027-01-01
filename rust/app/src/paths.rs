//! 程序自带的文件和用户数据在哪里。

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use workbench_core::runtime::paths::absolute;

/// 用户数据目录的名字，和旧版一致，升级后继续用原来的资料库。
const APP_FOLDER: &str = "workbench";
const USER_DATA_FLAG: &str = "--user-data-dir=";

pub struct AppPaths {
    pub assets: PathBuf,
    pub migrations: PathBuf,
    /// `kaoyan_verify.py` 和它放在一起。
    pub bridge_script: PathBuf,
    /// 程序所在目录，`workbench-mcp` 也在这里。
    pub program_dir: PathBuf,
    /// 从源码目录运行时为 false，这时才认测试用的环境变量。
    pub packaged: bool,
}

impl AppPaths {
    /// 安装后在程序旁边的 `resources/`，开发时在仓库里。
    pub fn find() -> Result<Self, String> {
        let program = std::env::current_exe().map_err(|error| format!("找不到程序所在目录。{error}"))?;
        let program_dir = program.parent().ok_or("找不到程序所在目录。")?.to_owned();
        let resources = program_dir.join("resources");
        let packaged = Self {
            assets: resources.join("web"),
            migrations: resources.join("migrations"),
            bridge_script: resources.join("kaoyan-bridge.py"),
            program_dir: program_dir.clone(),
            packaged: true,
        };
        if packaged.is_complete() {
            return Ok(packaged);
        }
        // 发布版不从源码目录找，程序里也就不带构建机器上的路径。
        #[cfg(debug_assertions)]
        {
            let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
            let source = Self {
                assets: repo.join("apps/web/dist"),
                migrations: repo.join("worker/migrations"),
                bridge_script: repo.join("apps/desktop/src/kaoyan-bridge.py"),
                program_dir,
                packaged: false,
            };
            if source.is_complete() {
                return Ok(source);
            }
        }
        Err(format!("程序文件不完整，请重新解压或安装。缺少 {}", resources.display()))
    }

    fn is_complete(&self) -> bool {
        self.assets.join("index.html").exists() && self.migrations.join("0001_init.sql").exists() && self.bridge_script.exists()
    }
}

/// 存放设置、日志和默认资料库的目录。
pub fn user_data_dir(args: impl Iterator<Item = std::ffi::OsString>) -> Result<PathBuf, String> {
    let chosen = args.filter_map(|arg| arg.to_str()?.strip_prefix(USER_DATA_FLAG).map(PathBuf::from)).last();
    let dir = match chosen {
        Some(dir) => dir,
        None => dirs::config_dir().ok_or("找不到当前用户的数据目录。")?.join(APP_FOLDER),
    };
    absolute(&dir).map_err(|error| format!("用户数据目录不可用。{error}"))
}

/// 只在测试里有意义的环境变量，安装后的程序不把它们传给子进程。
pub fn is_test_variable(name: &OsStr) -> bool {
    name == "WORKBENCH_TEST_DATE" || name == "WORKBENCH_ALLOW_TEST_CLOCK"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_folder_argument_wins() {
        let args = |list: &[&str]| user_data_dir(list.iter().map(Into::into).collect::<Vec<_>>().into_iter());
        let root = std::env::temp_dir();
        let flag = |name: &str| format!("{USER_DATA_FLAG}{}", root.join(name).display());
        assert_eq!(args(&[&flag("a"), "--other", &flag("b")]), Ok(root.join("b")));
        assert!(args(&[]).unwrap().ends_with(APP_FOLDER));
    }

    #[test]
    fn a_source_checkout_finds_its_files() {
        // 前端没有构建时找不到是对的。
        if let Ok(paths) = AppPaths::find() {
            assert!(!paths.packaged && paths.bridge_script.with_file_name("kaoyan_verify.py").exists());
        }
    }
}
