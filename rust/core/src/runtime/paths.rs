use crate::js;
use std::path::{Component, Path, PathBuf};

/// 去掉 `.` 和 `..` 的绝对路径，不访问磁盘。
pub fn absolute(path: &Path) -> std::io::Result<PathBuf> {
    let mut out = PathBuf::new();
    for part in std::path::absolute(path)?.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    Ok(out)
}

/// 用于比较的路径：去掉 Windows 长路径前缀，并在 Windows 上忽略大小写。先取得真实路径。
pub fn compare_key(path: &Path) -> PathBuf {
    if !cfg!(windows) {
        return path.to_owned();
    }
    let text = path.to_string_lossy();
    let plain = match text.strip_prefix(r"\\?\UNC\") {
        Some(share) => format!(r"\\{share}"),
        None => text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned(),
    };
    PathBuf::from(plain.to_lowercase())
}

/// `child` 是 `parent` 本身或位于其中。只比较文字，涉及符号链接时调用方先取真实路径。
pub fn is_inside(parent: &Path, child: &Path) -> bool {
    compare_key(child).starts_with(compare_key(parent))
}

/// URL 路径对应的相对文件路径，根路径对应 index.html。含空字节、反斜杠、冒号、空段、`.` 或 `..` 时为 None。
pub fn relative_path_from_url(pathname: &str) -> Option<String> {
    let decoded = js::decode_uri_component(pathname)?;
    if decoded == "/" {
        return Some("index.html".into());
    }
    if pathname.contains(['\0', '\\']) || decoded.contains(['\0', '\\', ':']) {
        return None;
    }
    let relative = decoded.get(1..)?;
    (!relative.split('/').any(|part| matches!(part, "" | "." | ".."))).then(|| relative.to_owned())
}
