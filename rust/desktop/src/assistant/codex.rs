//! 给外部助手的启动配置，以及 Codex 的 `config.toml` 里由本程序管理的那一段。

use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use toml_edit::{DocumentMut, Item};
use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::workspace_files::{RealIo, lstat_if_present, write_atomic};
use workbench_core::{AppError, Result};

const START: &str = "# >>> learning-workbench MCP";
const END: &str = "# <<< learning-workbench MCP";

#[derive(Debug, PartialEq, Eq)]
pub struct McpCommand {
    pub command: String,
    /// 旧安装写下的配置用 Electron 运行 `mcp.cjs`，仍要认得才能替换。新配置没有脚本。
    pub script: Option<String>,
    pub grant: String,
}

impl McpCommand {
    /// `program` 是随应用安装的 `workbench-mcp`。
    pub fn new(program: &Path, grant: &Path) -> Self {
        let text = |path: &Path| path.to_string_lossy().into_owned();
        Self { command: text(program), script: None, grant: text(grant) }
    }

    pub fn to_value(&self) -> Value {
        let args: Vec<Value> = self.script.iter().chain([&self.grant]).map(|arg| Value::from(arg.as_str())).collect();
        let mut value = Object::from_iter([("command", Value::from(self.command.as_str())), ("args", Value::Array(args))]);
        if self.script.is_some() {
            value.set("env", Object::from_iter([("ELECTRON_RUN_AS_NODE", "1")]));
        }
        Value::Object(value)
    }

    fn block(&self) -> String {
        let quote = |text: &String| js::to_json(text).replace('\u{7f}', "\\u007f");
        let args = self.script.iter().chain([&self.grant]).map(quote).collect::<Vec<_>>().join(", ");
        let env = match self.script {
            Some(_) => "\n\n[mcp_servers.learning_workbench.env]\nELECTRON_RUN_AS_NODE = \"1\"",
            None => "",
        };
        format!("{START}\n[mcp_servers.learning_workbench]\ncommand = {}\nargs = [ {args} ]{env}\n{END}", quote(&self.command))
    }

    /// 本程序可能生成过这条配置。逐字比较脚本路径：多一个斜杠就是用户改过的。
    fn generated(&self, grant: &str) -> bool {
        self.grant == grant
            && self.script.as_deref().map(Path::new).is_none_or(|script| {
                script.file_name().is_some_and(|name| name == "mcp.cjs")
                    && script.components().all(|part| part != Component::ParentDir)
                    && script.components().collect::<PathBuf>().as_os_str() == script.as_os_str()
            })
    }
}

#[derive(PartialEq)]
enum Entry {
    Absent,
    /// 形状和生成的一样，没有多出任何字段。
    Command(McpCommand),
    Custom,
}

fn command_in(item: &Item) -> Option<McpCommand> {
    let table = item.as_table_like()?;
    let args = table.get("args")?.as_array()?.iter().map(toml_edit::Value::as_str).collect::<Option<Vec<_>>>()?;
    let (script, grant) = match (args.as_slice(), table.get("env")) {
        ([grant], None) => (None, grant),
        ([script, grant], Some(env)) => {
            let env = env.as_table_like()?;
            if env.len() != 1 || env.get("ELECTRON_RUN_AS_NODE")?.as_str() != Some("1") {
                return None;
            }
            (Some((*script).to_owned()), grant)
        }
        _ => return None,
    };
    if table.len() != 2 + usize::from(script.is_some()) {
        return None;
    }
    Some(McpCommand { command: table.get("command")?.as_str()?.to_owned(), script, grant: (*grant).to_owned() })
}

fn unconfirmed() -> AppError {
    AppError::validation("无法确认 Codex 配置")
}

fn entry(source: &str) -> Result<Entry> {
    let document: DocumentMut = source.strip_prefix('\u{feff}').unwrap_or(source).parse().map_err(|_| unconfirmed())?;
    let found = document.get("mcp_servers").and_then(Item::as_table_like).and_then(|servers| servers.get("learning_workbench"));
    Ok(found.map_or(Entry::Absent, |item| command_in(item).map_or(Entry::Custom, Entry::Command)))
}

/// 只替换程序生成且未被用户编辑过的片段，其他服务器、注释和未知字段原样保留。
pub fn edit_codex(source: &str, command: &McpCommand, remove: bool) -> Result<String> {
    let block = command.block();
    let next = match entry(source)? {
        Entry::Absent if remove => return Ok(source.to_owned()),
        Entry::Absent => {
            let gap = if source.is_empty() || source.ends_with('\n') { "" } else { "\n" };
            format!("{source}{gap}{block}\n")
        }
        Entry::Command(existing) if !remove && existing == *command => return Ok(source.to_owned()),
        existing => {
            let custom = || AppError::validation("已存在自定义的 learning_workbench 配置，未覆盖。请在 Codex 中检查。");
            let prior = match existing {
                Entry::Command(existing) if existing.generated(&command.grant) => existing.block(),
                _ => return Err(custom()),
            };
            let original = if source.contains(&prior) { prior } else { prior.replace('\n', "\r\n") };
            let at = source.find(&original);
            if at.is_none() || at != source.rfind(&original) {
                return Err(custom());
            }
            source.replacen(&original, if remove { "" } else { &block }, 1)
        }
    };
    let expected = match entry(&next)? {
        Entry::Absent => remove,
        Entry::Command(written) => !remove && written == *command,
        Entry::Custom => false,
    };
    if expected { Ok(next) } else { Err(unconfirmed()) }
}

fn plain_file(info: &fs::Metadata) -> bool {
    // Windows 上标准库读不到硬链接数。
    #[cfg(unix)]
    if std::os::unix::fs::MetadataExt::nlink(info) != 1 {
        return false;
    }
    info.is_file()
}

pub fn update_codex(file: &Path, command: &McpCommand, remove: bool) -> Result<()> {
    let original = match lstat_if_present(file)? {
        None => None,
        Some(info) if !plain_file(&info) || info.len() > 4 * 1024 * 1024 => {
            return Err(AppError::validation("配置文件类型异常"));
        }
        Some(_) => match fs::read(file) {
            Ok(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        },
    };
    let source = original.as_deref().unwrap_or_default();
    let next = edit_codex(source, command, remove)?;
    if next == source {
        return Ok(());
    }
    if let Some(parent) = file.parent() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(parent)?;
    }
    // 写之前复核一次，别人改过就不覆盖。
    let mut unchanged = original.as_ref().map(|original| {
        move || {
            let bytes = fs::read(file)?;
            Ok(lstat_if_present(file)?.is_some_and(|info| plain_file(&info)) && String::from_utf8_lossy(&bytes) == *original)
        }
    });
    let check = unchanged.as_mut().map(|check| check as &mut dyn FnMut() -> Result<bool>);
    if write_atomic(&RealIo, file, next.as_bytes(), check)? {
        Ok(())
    } else {
        Err(AppError::conflict("配置已被修改，请重新连接"))
    }
}
