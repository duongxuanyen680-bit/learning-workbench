//! 几组测试共用的迁移目录和建库步骤。
#![allow(dead_code, clippy::unwrap_used)]

use std::path::{Path, PathBuf};

pub fn migrations() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../worker/migrations")
}

/// 复制迁移目录，供测试增删文件。
pub fn copy_migrations(target: &Path) -> PathBuf {
    std::fs::create_dir_all(target).unwrap();
    for name in workbench_core::runtime::migrate::list_migration_files(&migrations()).unwrap() {
        std::fs::copy(migrations().join(&name), target.join(&name)).unwrap();
    }
    target.to_owned()
}
