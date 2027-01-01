//! 外部 AI 助手启动的 MCP 服务：标准输入输出上逐行收发 JSON-RPC，工具调用转给打开着的工作台。
//! 唯一的参数是工作台写下的授权文件。

use std::collections::HashSet;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::thread;

use parking_lot::Mutex;
use workbench_core::js::{self, Object, Value};
use workbench_desktop::assistant::channel::{Tool, call_desktop, parse_suggestion};

const INSTRUCTIONS: &str = "使用 workbench_setup 完成初次配置，用 workbench_status 核对结果。脚本信任和写回权限只能由用户在工作台确认。";
const BAD_CALL: &str = "工具名或参数不正确。仅 workbench_setup 可选填 profile.json 和 kaoyan-skills 的本机绝对路径。";
/// 第一个是最新的，客户端要的版本不认识时用它。
const PROTOCOLS: [&str; 5] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];

fn main() {
    let grant = std::env::args_os().nth(1).map(PathBuf::from).unwrap_or_default();
    serve(std::io::stdin().lock(), std::io::stdout(), &grant);
}

enum Request {
    /// 直接能答的，含出错的回答。
    Answered(Object),
    /// 要等工作台回话，期间还得能收别的消息。
    Call {
        id: Value,
        name: String,
        args: Option<Value>,
    },
    Cancel(Value),
    Ignored,
}

fn serve(input: impl BufRead, output: impl Write + Send, grant: &Path) {
    let output = Mutex::new(output);
    let send = |message: &Object| {
        let mut output = output.lock();
        // 客户端关掉了输出就没有人可以告知。
        let _ = writeln!(output, "{}", js::to_json(message)).and_then(|()| output.flush());
    };
    // 还没回答的调用。被取消的从这里拿掉，结果就不再发。
    let pending = Mutex::new(HashSet::new());
    thread::scope(|scope| {
        for line in input.split(b'\n').map_while(std::io::Result::ok) {
            match read(&String::from_utf8_lossy(&line)) {
                Request::Answered(reply) => send(&reply),
                Request::Cancel(id) => {
                    pending.lock().remove(&js::to_json(&id));
                }
                Request::Call { id, name, args } => {
                    let key = js::to_json(&id);
                    pending.lock().insert(key.clone());
                    let (send, pending) = (&send, &pending);
                    scope.spawn(move || {
                        let result = call(grant, &name, args.as_ref());
                        if pending.lock().remove(&key) {
                            send(&success(id, result));
                        }
                    });
                }
                Request::Ignored => {}
            }
        }
    });
}

fn object<const N: usize>(fields: [(&str, Value); N]) -> Value {
    Value::Object(Object::from_iter(fields))
}

fn success(id: Value, result: Value) -> Object {
    Object::from_iter([("result", result), ("jsonrpc", Value::from("2.0")), ("id", id)])
}

fn error(id: Value, code: i32, message: &str) -> Object {
    let error = object([("code", Value::Number(code.into())), ("message", Value::from(message))]);
    Object::from_iter([("jsonrpc", Value::from("2.0")), ("id", id), ("error", error)])
}

/// 形状不对的消息不回话。
fn read(line: &str) -> Request {
    let Some(Value::Object(message)) = js::parse_json(line) else { return Request::Ignored };
    let known = message.keys().all(|key| matches!(key, "jsonrpc" | "id" | "method" | "params"));
    let params = message.get("params").map(Value::as_object);
    let (Some(method), Some("2.0")) = (message.get("method").and_then(Value::as_str), message.get("jsonrpc").and_then(Value::as_str))
    else {
        return Request::Ignored;
    };
    if !known || matches!(params, Some(None)) {
        return Request::Ignored;
    }
    let params = params.flatten();
    let param = |key| params.and_then(|params| params.get(key));
    let text = |key| param(key).and_then(Value::as_str);
    let id = match message.get("id") {
        None => {
            return match param("requestId") {
                Some(id) if method == "notifications/cancelled" => Request::Cancel(id.clone()),
                _ => Request::Ignored,
            };
        }
        Some(id @ Value::String(_)) => id.clone(),
        Some(Value::Number(id)) if js::safe_integer(*id).is_some() => Value::Number(*id),
        Some(_) => return Request::Ignored,
    };
    let invalid = |id| Request::Answered(error(id, -32603, "Invalid params"));
    let result = match method {
        "initialize" => {
            let client = param("clientInfo").and_then(Value::as_object);
            let named =
                client.is_some_and(|client| ["name", "version"].iter().all(|key| client.get(key).and_then(Value::as_str).is_some()));
            let (Some(wanted), true, true) = (text("protocolVersion"), param("capabilities").and_then(Value::as_object).is_some(), named)
            else {
                return invalid(id);
            };
            let protocol = PROTOCOLS.iter().find(|known| **known == wanted).unwrap_or(&PROTOCOLS[0]);
            object([
                ("protocolVersion", Value::from(*protocol)),
                ("capabilities", object([("tools", object([]))])),
                ("serverInfo", object([("name", Value::from("learning-workbench")), ("version", Value::from(env!("CARGO_PKG_VERSION")))])),
                ("instructions", Value::from(INSTRUCTIONS)),
            ])
        }
        "ping" => object([]),
        "tools/list" => object([("tools", Value::Array(Tool::ALL.into_iter().map(describe).collect()))]),
        "tools/call" => {
            let args = param("arguments");
            let (Some(name), true) = (text("name"), args.is_none_or(|args| args.as_object().is_some())) else { return invalid(id) };
            return Request::Call { id, name: name.to_owned(), args: args.cloned() };
        }
        _ => return Request::Answered(error(id, -32601, "Method not found")),
    };
    Request::Answered(success(id, result))
}

fn describe(tool: Tool) -> Value {
    let properties = match tool {
        Tool::Setup => [
            ("profilePath", "个人题库 profile.json 的绝对路径，须与 skillsRoot 一起传入"),
            ("skillsRoot", "本机 kaoyan-skills 根目录，须与 profilePath 一起传入"),
        ]
        .into_iter()
        .map(|(key, text)| (key, object([("type", Value::from("string")), ("description", Value::from(text))])))
        .collect(),
        _ => Object::new(),
    };
    object([
        ("name", Value::from(tool.name())),
        ("description", Value::from(tool.description())),
        (
            "inputSchema",
            object([
                ("type", Value::from("object")),
                ("additionalProperties", Value::Bool(false)),
                ("properties", Value::Object(properties)),
            ]),
        ),
        (
            "annotations",
            object([
                ("readOnlyHint", Value::Bool(tool != Tool::Setup)),
                ("destructiveHint", Value::Bool(false)),
                ("openWorldHint", Value::Bool(false)),
            ]),
        ),
    ])
}

fn call(grant: &Path, name: &str, args: Option<&Value>) -> Value {
    let tool = Tool::parse(name);
    let result = match (tool, parse_suggestion(tool, args)) {
        (Some(tool), Ok(paths)) => call_desktop(grant, tool, paths),
        _ => Object::from_iter([("error", BAD_CALL)]),
    };
    // 和页面判断 `!!result.error` 一致：非空文字才算错。
    let failed = result.get("error").and_then(Value::as_str).is_some_and(|error| !error.is_empty());
    let content = object([("type", Value::from("text")), ("text", Value::from(js::to_json(&result)))]);
    object([("content", Value::Array(vec![content])), ("structuredContent", Value::Object(result)), ("isError", Value::Bool(failed))])
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use workbench_desktop::assistant::channel::{Channel, Handler, Scope, SuggestedPaths};

    use super::*;

    fn replies(input: &str, grant: &Path) -> Vec<Value> {
        let mut output = Vec::new();
        serve(input.as_bytes(), &mut output, grant);
        String::from_utf8(output).unwrap().lines().map(|line| js::parse_json(line).unwrap()).collect()
    }

    #[test]
    fn answers_like_the_recorded_server() {
        let cases = js::parse_json(include_str!("mcp_cases.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let input = case.get("input").and_then(Value::as_str).unwrap();
            // 录制用的是 Linux 路径，Windows 上要带盘符才算本机路径。
            let input = if cfg!(windows) { input.replace("\"/tmp/", "\"C:/tmp/") } else { input.to_owned() };
            let expected: Vec<String> = case.get("output").and_then(Value::as_array).unwrap().iter().map(comparable).collect();
            let found: Vec<String> =
                replies(&format!("{input}\n"), Path::new("/nowhere/agent-access.json")).iter().map(comparable).collect();
            assert_eq!(found, expected, "{input}");
        }
    }

    /// 版本号跟着本包走；参数校验失败的说明文字来自录制时用的库，只比错误码。
    fn comparable(reply: &Value) -> String {
        let text = js::to_json(reply).replace(&format!("\"version\":\"{}\"", env!("CARGO_PKG_VERSION")), "\"version\":\"0.2.0\"");
        match reply.get("error") {
            Some(error) if error.get("code").and_then(Value::as_f64) == Some(-32603.0) => {
                text.split("\"message\"").next().unwrap().to_owned()
            }
            _ => text,
        }
    }

    struct Slow;

    impl Handler for Slow {
        fn scope(&self) -> Option<Scope> {
            Some(Scope { data_dir: "/data".into(), workspace_id: "ws".into() })
        }

        fn call(&self, tool: Tool, _: Option<SuggestedPaths>) -> Object {
            thread::sleep(Duration::from_millis(300));
            Object::from_iter([("tool", tool.name())])
        }
    }

    #[test]
    fn forwards_calls_while_staying_responsive() {
        let temp = tempfile::tempdir().unwrap();
        let grant = temp.path().join("agent-access.json");
        let channel = Channel::new(grant.clone());
        channel.enable(Arc::new(Slow)).unwrap();
        let call = |id| format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"tools/call","params":{{"name":"workbench_status"}}}}"#);
        let cancel = r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}"#;
        let ping = r#"{"jsonrpc":"2.0","id":3,"method":"ping"}"#;
        let found = replies(&format!("{}\n{}\n{cancel}\n{ping}\n", call(1), call(2)), &grant);
        let ids: Vec<_> = found.iter().map(|reply| reply.get("id").and_then(Value::as_f64).unwrap()).collect();
        assert_eq!(ids, [3.0, 1.0]);
        let content = found[1].get("result").and_then(|result| result.get("structuredContent")).unwrap();
        assert_eq!(js::to_json(content), r#"{"tool":"workbench_status"}"#);
        channel.stop();
    }
}
