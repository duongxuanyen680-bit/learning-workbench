//! 单元格：写入请求、存下的 JSON 和接口里的值。

use crate::domain::dates::is_calendar_date;
use crate::domain::ids::{is_row_id, parse_row_id};
use crate::domain::properties::{DatabaseProperty, MAX_OPTIONS, PropertyType};
use crate::domain::values::{has_control_character, read_record};
use crate::error::{AppError, Result, invalid};
use crate::js::{self, Value};
use crate::text_enum;
use serde::Serialize;
use std::collections::{HashMap, HashSet};

pub const MAX_TEXT_VALUE: usize = 2000;
pub const MAX_RELATION_LINKS: usize = 100;
const MAX_URL_LENGTH: usize = 2000;
const MAX_EMAIL_LENGTH: usize = 200;
const MAX_PHONE_LENGTH: usize = 40;
const MAX_NUMBER: f64 = 1e15;
const MAX_VALUE_JSON_BYTES: usize = 8192;
const BAD_VALUE: &str = "Invalid property value";

text_enum!(FormulaErrorCode { Type = "type", Divide = "divide", Cycle = "cycle", Missing = "missing", Syntax = "syntax" });

/// 存下的单元格值，按列的类型读出。
#[derive(Debug, Clone, PartialEq)]
pub enum CellValue {
    Text(String),
    Number(f64),
    Option(String),
    Options(Vec<String>),
    Date(String),
    Checkbox(bool),
    /// 文件名不在单元格里，由数据层补上。
    File {
        file_id: String,
        name: Option<String>,
    },
    Relation(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationLink {
    pub page_id: String,
    pub title: String,
}

/// 接口里的单元格值。没有值写成 null，用 `Option<PublicCell>`。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum PublicCell {
    Text(String),
    Number(f64),
    Bool(bool),
    Strings(Vec<String>),
    Links(Vec<RelationLink>),
    #[serde(rename_all = "camelCase")]
    File {
        file_id: String,
        name: Option<String>,
    },
    Error {
        error: FormulaErrorCode,
    },
}

/// 一行里存下的值，按列编号取。
pub type RowCells = HashMap<String, CellValue>;

/// 一行里算出来的值（关联、汇总、公式），按列编号取。
pub type ComputedRow = HashMap<String, Option<PublicCell>>;

#[derive(Debug, Clone, PartialEq)]
pub struct CellRequest {
    pub property_id: String,
    pub value: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub enum EncodedCell {
    Clear,
    Write {
        json: String,
        /// 文件列引用的文件，写入前要确认它存在。
        file_id: Option<String>,
    },
}

fn bad() -> AppError {
    AppError::validation(BAD_VALUE)
}

pub fn parse_date(value: &Value) -> Result<&str> {
    value.as_str().filter(|day| is_calendar_date(day)).ok_or_else(bad)
}

pub fn parse_finite_number(value: &Value) -> Result<f64> {
    value.as_f64().filter(|number| number.is_finite() && number.abs() <= MAX_NUMBER).ok_or_else(bad)
}

pub fn parse_cell_request(value: &Value) -> Result<CellRequest> {
    let body = read_record(value, BAD_VALUE)?;
    let value = body.get("value").ok_or_else(bad)?;
    Ok(CellRequest { property_id: parse_row_id(body.get("propertyId"))?.to_owned(), value: value.clone() })
}

/// 多选和关联的值：一组编号，重复的只留第一个。
fn distinct_ids(value: &Value, max: usize, known: impl Fn(&str) -> bool) -> Result<Vec<&str>> {
    let items = value.as_array().filter(|items| items.len() <= max).ok_or_else(bad)?;
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for item in items {
        let id = item.as_str().filter(|id| known(id)).ok_or_else(bad)?;
        if seen.insert(id) {
            ids.push(id);
        }
    }
    Ok(ids)
}

/// `new URL(value)` 能读出、协议是 http 或 https、并且不带账号密码。
fn is_web_address(value: &str) -> bool {
    let parsed = url::Url::parse(value).or_else(|error| match error {
        // 网页端不校验纯 ASCII 域名里的 xn-- 标签，换成普通标签再读一次。
        url::ParseError::IdnaError if value.is_ascii() => url::Url::parse(&value.to_ascii_lowercase().replace("--", "-x")),
        _ => Err(error),
    });
    parsed
        .is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.username().is_empty() && url.password().is_none_or(str::is_empty))
}

/// 检查写入的值，换成要存的 JSON。null 表示清空。
pub fn encode_cell(property: &DatabaseProperty, value: &Value) -> Result<EncodedCell> {
    let kind = property.kind();
    if !kind.writable() {
        return invalid("Property is read-only");
    }
    if value.is_null() {
        return Ok(EncodedCell::Clear);
    }
    let require = |ok: bool| if ok { Ok(()) } else { Err(bad()) };
    let mut file_id = None;
    let json = match kind {
        PropertyType::Text => {
            let text: String = value.as_str().ok_or_else(bad)?.chars().filter(|c| !c.is_control()).collect();
            require((1..=MAX_TEXT_VALUE).contains(&js::code_points(&text)))?;
            js::to_json(&text)
        }
        PropertyType::Url | PropertyType::Email | PropertyType::Phone => {
            let text = value.as_str().ok_or_else(bad)?;
            let length = js::code_points(text);
            require(match kind {
                PropertyType::Url => length <= MAX_URL_LENGTH && !has_control_character(text) && is_web_address(text),
                PropertyType::Email => {
                    length <= MAX_EMAIL_LENGTH
                        && !text.contains(js::is_space)
                        && text.split_once('@').is_some_and(|(name, host)| !name.is_empty() && !host.is_empty() && !host.contains('@'))
                }
                _ => (1..=MAX_PHONE_LENGTH).contains(&length) && text.bytes().all(|b| b.is_ascii_digit() || b"+-() ".contains(&b)),
            })?;
            js::to_json(text)
        }
        PropertyType::Number => js::to_json(&parse_finite_number(value)?),
        PropertyType::Date => js::to_json(parse_date(value)?),
        PropertyType::Checkbox => js::to_json(&value.as_bool().ok_or_else(bad)?),
        PropertyType::Select | PropertyType::Status => {
            let id = value.as_str().filter(|id| property.option(id).is_some()).ok_or_else(bad)?;
            js::to_json(id)
        }
        PropertyType::MultiSelect => js::to_json(&distinct_ids(value, MAX_OPTIONS, |id| property.option(id).is_some())?),
        PropertyType::Relation => js::to_json(&distinct_ids(value, MAX_RELATION_LINKS, is_row_id)?),
        // 只读的类型在开头已经拒绝，剩下的是文件列。
        PropertyType::File | PropertyType::CreatedTime | PropertyType::EditedTime | PropertyType::Rollup | PropertyType::Formula => {
            let id = parse_row_id(Some(value))?;
            file_id = Some(id.to_owned());
            js::to_json(&js::Object::from_iter([("fileId", id)]))
        }
    };
    require(json.len() <= MAX_VALUE_JSON_BYTES)?;
    Ok(EncodedCell::Write { json, file_id })
}

/// 读出存下的值。和列的类型对不上时为 None。
pub fn cell_from_json(kind: PropertyType, value_json: &str) -> Option<CellValue> {
    let parsed = js::parse_json(value_json)?;
    let strings = |value: Value| match value {
        Value::Array(items) => items.into_iter().map(|item| if let Value::String(text) = item { Some(text) } else { None }).collect(),
        _ => None::<Vec<String>>,
    };
    Some(match (kind, parsed) {
        (PropertyType::Text | PropertyType::Url | PropertyType::Email | PropertyType::Phone, Value::String(text)) => CellValue::Text(text),
        (PropertyType::Number, Value::Number(number)) if number.is_finite() => CellValue::Number(number),
        (PropertyType::Date, Value::String(day)) => CellValue::Date(day),
        (PropertyType::Checkbox, Value::Bool(checked)) => CellValue::Checkbox(checked),
        (PropertyType::Select | PropertyType::Status, Value::String(id)) => CellValue::Option(id),
        (PropertyType::MultiSelect, value) => CellValue::Options(strings(value)?),
        (PropertyType::Relation, value) => CellValue::Relation(strings(value)?),
        (PropertyType::File, value) => CellValue::File { file_id: value.get("fileId")?.as_str()?.to_owned(), name: None },
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::properties::{PropertyConfig, PublicOption};
    use crate::domain::table_cases::{check, list, load, text};
    use crate::js::Object;

    fn property(kind: PropertyType) -> DatabaseProperty {
        let options =
            [("o1", "甲"), ("o2", "乙"), ("o3", "丙")].map(|(id, name)| PublicOption { id: id.into(), name: name.into(), group: None });
        DatabaseProperty {
            id: format!("p_{}", kind.as_str()),
            name: kind.as_str().into(),
            config: PropertyConfig::new(kind, options.into()),
        }
    }

    fn encoded_json(cell: EncodedCell) -> String {
        let (clear, json, file_id) = match cell {
            EncodedCell::Clear => (true, None, None),
            EncodedCell::Write { json, file_id } => (false, Some(json), file_id),
        };
        js::to_json(&Object::from_iter([("clear", Value::from(clear)), ("json", json.into()), ("fileId", file_id.into())]))
    }

    fn decoded_json(cell: CellValue) -> Value {
        let (kind, key, value): (&str, &str, Value) = match cell {
            CellValue::Text(text) => ("text", "text", text.into()),
            CellValue::Number(number) => ("number", "number", number.into()),
            CellValue::Option(id) => ("option", "optionId", id.into()),
            CellValue::Options(ids) => ("options", "optionIds", ids.into_iter().map(Value::from).collect::<Vec<_>>().into()),
            CellValue::Date(day) => ("date", "date", day.into()),
            CellValue::Checkbox(checked) => ("checkbox", "checked", checked.into()),
            CellValue::File { file_id, name } => {
                let entries = [("kind", Value::from("file")), ("fileId", file_id.into()), ("name", name.into())];
                return Object::from_iter(entries).into();
            }
            CellValue::Relation(ids) => ("relation", "pageIds", ids.into_iter().map(Value::from).collect::<Vec<_>>().into()),
        };
        Object::from_iter([("kind", Value::from(kind)), (key, value)]).into()
    }

    #[test]
    fn encoding_and_decoding_match_the_cases() {
        let cases = load(include_str!("cells_cases.json"));
        for case in list(&cases, "encode") {
            let property = property(PropertyType::parse(text(case, "type")).unwrap());
            check(case, encode_cell(&property, &load(text(case, "input"))).map(encoded_json));
        }
        for case in list(&cases, "decode") {
            let kind = PropertyType::parse(text(case, "type")).unwrap();
            let got = cell_from_json(kind, text(case, "text")).map_or(Value::Null, decoded_json);
            assert_eq!(js::to_json(&got), text(case, "ok"), "{kind:?} {}", text(case, "text"));
        }
        for case in list(&cases, "requests") {
            let got = parse_cell_request(&load(text(case, "input"))).map(|request| {
                js::to_json(&Object::from_iter([("propertyId", Value::from(request.property_id)), ("value", request.value)]))
            });
            check(case, got);
        }
    }

    #[test]
    fn public_cells_serialize_like_the_api() {
        for (cell, json) in [
            (PublicCell::Number(f64::NAN), "null"),
            (PublicCell::Number(-0.0), "0"),
            (PublicCell::Strings(Vec::new()), "[]"),
            (PublicCell::Links(vec![RelationLink { page_id: "r".into(), title: "题".into() }]), r#"[{"pageId":"r","title":"题"}]"#),
            (PublicCell::File { file_id: "f".into(), name: None }, r#"{"fileId":"f","name":null}"#),
            (PublicCell::Error { error: FormulaErrorCode::Divide }, r#"{"error":"divide"}"#),
        ] {
            assert_eq!(js::to_json(&cell), json);
        }
    }
}
