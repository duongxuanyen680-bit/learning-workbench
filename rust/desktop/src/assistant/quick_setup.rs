//! 快速设置里的考研部分：在固定位置找个人题库和脚本目录，经本人确认后写连接配置。

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::data_files::{KAOYAN_CONFIG_FILE, KAOYAN_PENDING_FILE};
use workbench_core::runtime::paths::{compare_key, real_path};
use workbench_core::runtime::workspace_files::{RealIo, write_atomic};

use super::channel::SuggestedPaths;

/// 页面契约里的 `KaoyanConnection`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Connection {
    Connected,
    Existing,
    MissingProfile,
    MissingSkills,
    Ambiguous,
    Invalid,
    PythonMissing,
    Cancelled,
    Pending,
    Failed,
}

/// 当前资料库里考研配置的读盘结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigState {
    Unconfigured,
    Invalid,
    Configured,
}

impl Connection {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Connected => "connected",
            Self::Existing => "existing",
            Self::MissingProfile => "missing-profile",
            Self::MissingSkills => "missing-skills",
            Self::Ambiguous => "ambiguous",
            Self::Invalid => "invalid",
            Self::PythonMissing => "python-missing",
            Self::Cancelled => "cancelled",
            Self::Pending => "pending",
            Self::Failed => "failed",
        }
    }
}

impl ConfigState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unconfigured => "unconfigured",
            Self::Invalid => "invalid",
            Self::Configured => "configured",
        }
    }
}

/// 已配置题库的实际状态。
pub enum KaoyanProbe {
    /// 只读检查的结果，至少含科目和数量。
    Ready(Object),
    PythonMissing,
    Unavailable,
}

/// 考研模块提供的能力。
pub trait Kaoyan {
    fn config_state(&self) -> ConfigState;
    fn status(&self) -> KaoyanProbe;
    /// 两条路径能否通过配置校验。
    fn validate(&self, paths: &SuggestedPaths) -> bool;
    /// 用临时的 Python 桥读一次，给出它实际读到的 profile 路径。
    fn preview(&self, paths: &SuggestedPaths) -> Result<PathBuf, Connection>;
    fn reload(&self, data_dir: &Path) -> workbench_core::Result<()>;
}

pub struct Locations<'a> {
    pub data_dir: &'a Path,
    pub home: &'a Path,
    pub documents: &'a Path,
    pub app_dir: &'a Path,
    pub env: &'a dyn Fn(&str) -> Option<String>,
}

/// 固定位置里的真实路径，同一个文件只算一次。`marker` 非空时路径是目录。
fn candidates(paths: impl IntoIterator<Item = PathBuf>, marker: &str) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for path in paths.into_iter().filter(|path| path.is_absolute()) {
        // 常用位置可以不存在。
        let Ok(real) = real_path(&path) else { continue };
        let target = if marker.is_empty() { real.clone() } else { real.join(marker) };
        if target.is_file() && !found.contains(&real) {
            found.push(real);
        }
    }
    found
}

/// 只查固定位置，发现阶段不加载任何 Python 代码。显式路径失效时不能悄悄连接另一份台账。
pub fn discover_kaoyan(at: &Locations<'_>) -> Result<SuggestedPaths, Connection> {
    let Locations { data_dir, home, documents, app_dir, env } = *at;
    let parent = |path: &'_ Path| path.parent().unwrap_or(path).to_owned();
    let variable = |name| env(name).map(|value| js::trim(&value).to_owned()).filter(|value| !value.is_empty());
    let expand = |value: &str| match value.strip_prefix("~/").or_else(|| value.strip_prefix("~\\")) {
        Some(rest) => home.join(rest),
        None => PathBuf::from(value),
    };
    let roots = [data_dir.to_owned(), parent(data_dir), home.to_owned(), documents.to_owned(), app_dir.to_owned(), parent(app_dir)];

    let mut profile = variable("KAOYAN_PROFILE");
    if profile.is_none() {
        let custom = variable("KAOYAN_PROFILE_POINTER");
        let pointer = custom.as_deref().map_or_else(|| home.join(".config/kaoyan-skills/active-profile.json"), expand);
        if !pointer.is_absolute() {
            return Err(Connection::Invalid);
        }
        match fs::metadata(&pointer) {
            Ok(info) if info.is_file() && info.len() <= 64 * 1024 => {
                let bytes = fs::read(&pointer).map_err(|_| Connection::Invalid)?;
                let text = String::from_utf8_lossy(&bytes);
                let parsed = js::parse_json(text.strip_prefix('\u{feff}').unwrap_or(&text));
                let path = parsed.as_ref().and_then(|value| value.get("profile_path")).and_then(Value::as_str);
                profile = Some(path.filter(|path| !js::trim(path).is_empty()).ok_or(Connection::Invalid)?.to_owned());
            }
            Err(error) if custom.is_none() && error.kind() == ErrorKind::NotFound => {}
            _ => return Err(Connection::Invalid),
        }
    }
    let profiles = match &profile {
        Some(path) => candidates([expand(path)], ""),
        None => {
            let common =
                roots.iter().flat_map(|base| ["my-kaoyan-data", "kaoyan-data"].map(|folder| base.join(folder).join("profile.json")));
            candidates([data_dir.join("profile.json")].into_iter().chain(common), "")
        }
    };
    let found_profile = match profiles.as_slice() {
        [found] => found,
        [] if profile.is_some() => return Err(Connection::Invalid),
        [] => return Err(Connection::MissingProfile),
        _ => return Err(Connection::Ambiguous),
    };

    const BUILDER: &str = "skills/kaoyan-dashboard/scripts/dashboard_core/builder.py";
    let skills = match variable("KAOYAN_SKILLS_REPO") {
        Some(repo) => candidates([expand(&repo)], BUILDER),
        None => {
            let beside = parent(&parent(found_profile));
            let nested = roots.iter().chain([&beside]).map(|dir| dir.join("kaoyan-skills"));
            let personal = ["kaoyan-skills-main", ".codex", ".agents", ".claude"].map(|name| home.join(name));
            candidates(nested.chain(personal), BUILDER)
        }
    };
    let text = |path: &Path| path.to_string_lossy().into_owned();
    match skills.as_slice() {
        [found] => Ok(SuggestedPaths { profile_path: text(found_profile), skills_root: text(found) }),
        [] => Err(Connection::MissingSkills),
        _ => Err(Connection::Ambiguous),
    }
}

/// 路径本身就是解开链接后的真实路径。
fn is_real(path: &str, real: &Path) -> bool {
    compare_key(Path::new(path)) == compare_key(real)
}

/// 调用者持有工作区切换队列。已有连接（包括已核验的写回会话）一律保留。
pub fn connect_kaoyan(
    service: &dyn Kaoyan,
    at: &Locations<'_>,
    restore_pending: bool,
    confirm: impl FnOnce(&SuggestedPaths) -> bool,
    suggestion: Option<SuggestedPaths>,
) -> Connection {
    if restore_pending {
        return Connection::Pending;
    }
    let state = service.config_state();
    if state == ConfigState::Invalid {
        return Connection::Invalid;
    }
    match fs::symlink_metadata(at.data_dir.join(KAOYAN_PENDING_FILE)) {
        Ok(_) => return Connection::Pending,
        Err(error) if error.kind() != ErrorKind::NotFound => return Connection::Failed,
        Err(_) => {}
    }
    if state == ConfigState::Configured {
        return match service.status() {
            KaoyanProbe::Ready(_) => Connection::Existing,
            KaoyanProbe::PythonMissing => Connection::PythonMissing,
            KaoyanProbe::Unavailable => Connection::Invalid,
        };
    }
    // 对助手建议的路径，用户确认之前不探测文件是否存在。
    let suggested = suggestion.is_some();
    let paths = match suggestion.map_or_else(|| discover_kaoyan(at), Ok) {
        Ok(paths) => paths,
        Err(state) => return state,
    };
    if !confirm(&paths) {
        return Connection::Cancelled;
    }
    let real = |path: &str| real_path(Path::new(path)).is_ok_and(|real| is_real(path, &real));
    if suggested && !(service.validate(&paths) && real(&paths.profile_path) && real(&paths.skills_root)) {
        return Connection::Invalid;
    }
    match service.preview(&paths).map(|read| real_path(&read)) {
        Ok(Ok(read)) if is_real(&paths.profile_path, &read) => {}
        Ok(Ok(_)) => return Connection::Invalid,
        Ok(Err(_)) => return Connection::Failed,
        Err(state) => return state,
    }
    // 即使核对期间另一个程序创建了配置，也不覆盖它。
    let config = format!("{}\n", js::to_json_pretty(&paths));
    let written = write_atomic(&RealIo, &at.data_dir.join(KAOYAN_CONFIG_FILE), config.as_bytes(), None);
    match written.and_then(|written| if written { service.reload(at.data_dir).map(|()| true) } else { Ok(false) }) {
        Ok(true) => Connection::Connected,
        _ => Connection::Failed,
    }
}
