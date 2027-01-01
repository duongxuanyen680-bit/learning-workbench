//! 表格规则单元测试读对照数据用的小工具。数据由 `rust/cases/` 下的生成器写出。

use crate::domain::cells::{FormulaErrorCode, PublicCell, RelationLink};
use crate::domain::properties::{DatabaseProperty, PropertyConfig, PropertyType, PublicOption};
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

/// 对照数据里的列：编号、名字、类型和选项。
pub fn properties(value: &Value) -> Vec<DatabaseProperty> {
    let option = |item: &Value| PublicOption { id: text(item, "id").into(), name: text(item, "name").into(), group: None };
    list(value, "properties")
        .iter()
        .map(|item| DatabaseProperty {
            id: text(item, "id").into(),
            name: text(item, "name").into(),
            config: PropertyConfig::new(
                PropertyType::parse(text(item, "type")).unwrap(),
                list(item, "options").iter().map(option).collect(),
            ),
        })
        .collect()
}

/// 现算出来的值。JSON 写不出的 NaN 记作 `{"nan":true}`。
pub fn public_cell(value: &Value) -> Option<PublicCell> {
    Some(match value {
        Value::Null => return None,
        Value::Bool(flag) => PublicCell::Bool(*flag),
        Value::Number(number) => PublicCell::Number(*number),
        Value::String(text) => PublicCell::Text(text.clone()),
        Value::Array(items) if items.iter().all(|item| item.as_str().is_some()) => {
            PublicCell::Strings(items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        }
        Value::Array(items) => {
            let link = |item: &Value| RelationLink { page_id: text(item, "pageId").into(), title: text(item, "title").into() };
            PublicCell::Links(items.iter().map(link).collect())
        }
        Value::Object(object) if object.has("nan") => PublicCell::Number(f64::NAN),
        Value::Object(object) if object.has("error") => PublicCell::Error { error: FormulaErrorCode::parse(text(value, "error")).unwrap() },
        Value::Object(object) => {
            PublicCell::File { file_id: text(value, "fileId").into(), name: object.get("name").and_then(Value::as_str).map(str::to_owned) }
        }
    })
}
