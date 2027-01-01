//! 表格规则单元测试读对照数据用的小工具。数据由 `rust/cases/` 下的生成器写出。

use crate::error::Result;
use crate::js::{self, Value};

pub fn load(text: &str) -> Value {
    js::parse_json(text).expect("cases are JSON")
}

pub fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value.get(key).and_then(Value::as_array).unwrap_or_else(|| panic!("missing list {key}"))
}

pub fn text<'a>(case: &'a Value, key: &str) -> &'a str {
    case.get(key).and_then(Value::as_str).unwrap_or_else(|| panic!("missing text {key}"))
}

/// 成功时核对 `ok` 里的 JSON 文字，拒绝时核对错误文字。
pub fn check(case: &Value, got: Result<String>) {
    let got = got.map_err(|error| error.to_string());
    let expected = match case.get("error").and_then(Value::as_str) {
        Some(error) => Err(error.to_owned()),
        None => Ok(text(case, "ok").to_owned()),
    };
    assert_eq!(got, expected, "{}", js::to_json(case));
}
