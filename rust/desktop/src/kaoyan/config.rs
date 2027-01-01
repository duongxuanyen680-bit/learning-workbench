//! 当前数据目录的考研连接配置：校验和读写 `kaoyan-config.json`。

use super::process::{is_executable_candidate, is_windows_batch};
use serde::Serialize;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use workbench_core::Result;
use workbench_core::js::{self, Value};
use workbench_core::runtime::data_files::KAOYAN_CONFIG_FILE;
use workbench_core::runtime::paths::absolute;
use workbench_core::runtime::workspace_files::{replace_file, serialize_file};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KaoyanConfig {
    pub profile_path: String,
    pub skills_root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub python_path: Option<String>,
}

/// 读盘结果：文件不存在是 unconfigured，文件损坏或路径失效是 invalid。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum KaoyanConfigLoad {
    #[default]
    Unconfigured,
    Invalid {
        message: String,
    },
    Configured {
        config: KaoyanConfig,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum SaveKaoyanConfigResult {
    Saved { config: KaoyanConfig },
    Rejected { message: String },
}

/// 判断一个目录是不是完整的 kaoyan-skills 用的文件。
pub fn builder_relative() -> PathBuf {
    ["skills", "kaoyan-dashboard", "scripts", "dashboard_core", "builder.py"].iter().collect()
}

pub fn config_path(data_dir: &Path) -> PathBuf {
    let path = data_dir.join(KAOYAN_CONFIG_FILE);
    absolute(&path).unwrap_or(path)
}

/// 两条路径都必须是绝对路径，profile 是已存在的文件，skillsRoot 是含 `builder.py` 的目录。
pub fn validate_config(input: &Value) -> std::result::Result<KaoyanConfig, String> {
    let input = input.as_object().ok_or("考研配置必须是 JSON 对象")?;
    // Windows 上以分隔符开头、没有盘符的路径也算绝对路径。
    let rooted = |key: &str| {
        let path = input.get(key).and_then(Value::as_str).filter(|path| Path::new(path).has_root());
        path.ok_or_else(|| format!("{key} 必须是绝对路径"))
    };
    let (profile, skills) = (rooted("profilePath")?, rooted("skillsRoot")?);
    if !Path::new(profile).is_file() {
        return Err(format!("profile.json 不存在或不是文件：{profile}"));
    }
    if !Path::new(skills).is_dir() {
        return Err(format!("kaoyan-skills 根目录不存在：{skills}"));
    }
    if !Path::new(skills).join(builder_relative()).is_file() {
        return Err(format!("所选目录不是完整的 kaoyan-skills（缺少 {}）：{skills}", builder_relative().display()));
    }
    let resolve = |path: &str| absolute(Path::new(path)).map_or_else(|_| path.to_owned(), |path| path.to_string_lossy().into_owned());
    let python_path = match input.get("pythonPath") {
        None | Some(Value::Null) => None,
        Some(value) => match js::trim(value.as_str().ok_or("pythonPath 必须是字符串")?) {
            "" => None,
            path if !Path::new(path).has_root() => return Err("pythonPath 必须是绝对路径".into()),
            path if is_windows_batch(path) => {
                return Err(format!("Windows 下不支持直接启动 .bat 或 .cmd 包装脚本，请选择真实的 python.exe：{path}"));
            }
            path if !is_executable_candidate(Path::new(path)) => return Err(format!("自定义 Python 不存在或不可执行：{path}")),
            path => Some(resolve(path)),
        },
    };
    Ok(KaoyanConfig { profile_path: resolve(profile), skills_root: resolve(skills), python_path })
}

pub(super) fn read_config(data_dir: &Path) -> KaoyanConfigLoad {
    let invalid = |message| KaoyanConfigLoad::Invalid { message };
    let bytes = match fs::read(config_path(data_dir)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return KaoyanConfigLoad::Unconfigured,
        Err(error) => return invalid(format!("无法读取 {KAOYAN_CONFIG_FILE}：Error: {error}")),
    };
    let Some(parsed) = js::parse_json(&String::from_utf8_lossy(&bytes)) else {
        return invalid(format!("{KAOYAN_CONFIG_FILE} 不是合法 JSON"));
    };
    validate_config(&parsed).map_or_else(invalid, |config| KaoyanConfigLoad::Configured { config })
}

/// 同目录临时文件写完并落盘后改名覆盖。
pub fn write_config(data_dir: &Path, config: &KaoyanConfig) -> Result<()> {
    replace_file(&config_path(data_dir), format!("{}\n", js::to_json_pretty(config)).as_bytes())
}

pub(super) fn remove_config(data_dir: &Path) -> Result<()> {
    let path = config_path(data_dir);
    serialize_file(&path, || match fs::remove_file(&path) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(io::Error::into(error)),
        _ => Ok(()),
    })
}
