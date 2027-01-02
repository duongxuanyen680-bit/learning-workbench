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
    PathBuf::from(without_verbatim(path).to_string_lossy().to_lowercase())
}

/// 去掉 Windows 的 `\\?\` 长路径前缀，给用户看和与旧记录比较都用普通写法。
fn without_verbatim(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    match (text.strip_prefix(r"\\?\UNC\"), text.strip_prefix(r"\\?\")) {
        (Some(share), _) => PathBuf::from(format!(r"\\{share}")),
        (None, Some(plain)) => PathBuf::from(plain),
        (None, None) => path.to_owned(),
    }
}

/// 解开符号链接后的真实路径。目录必须存在。
pub fn real_path(path: &Path) -> std::io::Result<PathBuf> {
    let real = std::fs::canonicalize(absolute(path)?)?;
    Ok(if cfg!(windows) { without_verbatim(&real) } else { real })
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
