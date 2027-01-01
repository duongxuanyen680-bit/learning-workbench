//! 表格视图：筛选、排序、看板分组、封面和日历列的设置。

use crate::domain::cells::{MAX_TEXT_VALUE, parse_date, parse_finite_number};
use crate::domain::ids::parse_row_id;
use crate::domain::properties::{DatabaseProperty, PropertyType, ValueKind};
use crate::domain::values::{has_control_character, read_record};
use crate::error::{AppError, Result, invalid};
use crate::js::{self, Object, Value};
use crate::text_enum;
use serde::Serialize;

pub const MAX_FILTER_DEPTH: usize = 3;
pub const MAX_FILTER_NODES: usize = 30;
const MAX_VIEW_JSON_BYTES: usize = 8192;
const BAD_VIEW: &str = "Invalid view";

/// 网页端查操作名时这些继承来的名字也算查到，于是选项列上要带一个选项编号。它们不匹配任何行。
const INHERITED_NAMES: [&str; 12] = [
    "constructor",
    "__defineGetter__",
    "__defineSetter__",
    "hasOwnProperty",
    "__lookupGetter__",
    "__lookupSetter__",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toString",
    "valueOf",
    "__proto__",
    "toLocaleString",
];

text_enum!(ViewType { Table = "table", Board = "board", List = "list", Gallery = "gallery", Calendar = "calendar" });

text_enum!(Direction { Asc = "asc", Desc = "desc" });

text_enum!(FilterOp { And = "and", Or = "or" });

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum FilterValue {
    Text(String),
    Number(f64),
    Bool(bool),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewFilter {
    pub property_id: String,
    pub operator: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<FilterValue>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewSort {
    pub property_id: String,
    pub direction: Direction,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FilterGroup {
    pub op: FilterOp,
    pub items: Vec<FilterNode>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum FilterNode {
    Leaf(ViewFilter),
    Group(FilterGroup),
}

/// 序列化出来就是存进 `config_json` 的文字。外层 None 表示没有这个键，里层 None 写成 null。
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewConfig {
    pub filters: Vec<ViewFilter>,
    pub sorts: Vec<ViewSort>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub view_type: Option<ViewType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_property_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_property_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date_property_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter: Option<Option<FilterGroup>>,
}

fn bad() -> AppError {
    AppError::validation(BAD_VIEW)
}

fn find<'a>(properties: &'a [DatabaseProperty], id: &str) -> Result<&'a DatabaseProperty> {
    properties.iter().find(|property| property.id == id).ok_or_else(bad)
}

fn filter_value(kind: ValueKind, value: &Value, property: &DatabaseProperty) -> Result<Option<FilterValue>> {
    let text = |accept: &dyn Fn(&str) -> bool| value.as_str().filter(|text| accept(text)).map(str::to_owned).ok_or_else(bad);
    Ok(Some(match kind {
        ValueKind::None => return Ok(None),
        ValueKind::Text => {
            FilterValue::Text(text(&|text| !has_control_character(text) && (1..=MAX_TEXT_VALUE).contains(&js::code_points(text)))?)
        }
        ValueKind::Number => FilterValue::Number(parse_finite_number(value)?),
        ValueKind::Date => FilterValue::Text(parse_date(value)?.to_owned()),
        ValueKind::Boolean => FilterValue::Bool(value.as_bool().ok_or_else(bad)?),
        ValueKind::Option => FilterValue::Text(text(&|id| property.option(id).is_some())?),
    }))
}

fn parse_filter(value: &Value, properties: &[DatabaseProperty]) -> Result<ViewFilter> {
    let body = read_record(value, BAD_VIEW)?;
    let operator = body.get("operator").and_then(Value::as_str).ok_or_else(bad)?;
    let property_id = parse_row_id(body.get("propertyId"))?;
    let property = find(properties, property_id)?;
    let inherited = || INHERITED_NAMES.iter().find(|name| **name == operator).map(|name| (*name, ValueKind::Option));
    let (operator, kind) =
        property.kind().operators().iter().find(|(name, _)| *name == operator).copied().or_else(inherited).ok_or_else(bad)?;
    let value = match body.get("value") {
        None if kind == ValueKind::None => None,
        Some(value) if kind != ValueKind::None => filter_value(kind, value, property)?,
        _ => return invalid(BAD_VIEW),
    };
    Ok(ViewFilter { property_id: property_id.to_owned(), operator, value })
}

fn parse_sort(value: &Value, properties: &[DatabaseProperty]) -> Result<ViewSort> {
    let body = read_record(value, BAD_VIEW)?;
    let property_id = parse_row_id(body.get("propertyId"))?;
    find(properties, property_id)?;
    let direction = body.get("direction").and_then(Value::as_str).and_then(Direction::parse).ok_or_else(bad)?;
    Ok(ViewSort { property_id: property_id.to_owned(), direction })
}

fn count_node(nodes: &mut usize) -> Result<()> {
    *nodes += 1;
    if *nodes > MAX_FILTER_NODES { invalid(BAD_VIEW) } else { Ok(()) }
}

fn parse_group(value: &Value, properties: &[DatabaseProperty], depth: usize, nodes: &mut usize) -> Result<FilterGroup> {
    if depth > MAX_FILTER_DEPTH {
        return invalid(BAD_VIEW);
    }
    let body = read_record(value, BAD_VIEW)?;
    let op = body.get("op").and_then(Value::as_str).and_then(FilterOp::parse).ok_or_else(bad)?;
    let items = body.get("items").and_then(Value::as_array).filter(|items| !items.is_empty()).ok_or_else(bad)?;
    count_node(nodes)?;
    let items = items
        .iter()
        .map(|item| {
            let record = read_record(item, BAD_VIEW)?;
            if record.has("op") || record.has("items") {
                Ok(FilterNode::Group(parse_group(item, properties, depth + 1, nodes)?))
            } else {
                count_node(nodes)?;
                Ok(FilterNode::Leaf(parse_filter(item, properties)?))
            }
        })
        .collect::<Result<_>>()?;
    Ok(FilterGroup { op, items })
}

/// 看板分组、封面、日历这三个“指向某一列”的键。
fn parse_column(body: &Object, key: &str, properties: &[DatabaseProperty], allowed: &[PropertyType]) -> Result<Option<Option<String>>> {
    let Some(value) = body.get(key) else { return Ok(None) };
    if value.is_null() {
        return Ok(Some(None));
    }
    let id = parse_row_id(Some(value))?;
    if !allowed.contains(&find(properties, id)?.kind()) {
        return invalid(BAD_VIEW);
    }
    Ok(Some(Some(id.to_owned())))
}

pub fn parse_view_config(value: &Value, properties: &[DatabaseProperty]) -> Result<ViewConfig> {
    let body = read_record(value, BAD_VIEW)?;
    let list = |key| body.get(key).and_then(Value::as_array).ok_or_else(bad);
    let (filters, sorts) = (list("filters")?, list("sorts")?);
    let config = ViewConfig {
        filters: filters.iter().map(|item| parse_filter(item, properties)).collect::<Result<_>>()?,
        sorts: sorts.iter().map(|item| parse_sort(item, properties)).collect::<Result<_>>()?,
        view_type: body.get("type").map(|kind| kind.as_str().and_then(ViewType::parse).ok_or_else(bad)).transpose()?,
        group_property_id: parse_column(body, "groupPropertyId", properties, &[PropertyType::Select, PropertyType::Status])?,
        cover_property_id: parse_column(body, "coverPropertyId", properties, &[PropertyType::File])?,
        date_property_id: parse_column(body, "datePropertyId", properties, &[PropertyType::Date])?,
        filter: body
            .get("filter")
            .map(|tree| if tree.is_null() { Ok(None) } else { parse_group(tree, properties, 1, &mut 0).map(Some) })
            .transpose()?,
    };
    if view_json(&config).len() > MAX_VIEW_JSON_BYTES {
        return invalid(BAD_VIEW);
    }
    Ok(config)
}

/// 读出存下的视图。不合格时整个视图当作空的。
pub fn read_view_config(stored: &Value, properties: &[DatabaseProperty]) -> ViewConfig {
    parse_view_config(stored, properties).unwrap_or_default()
}

pub fn view_json(config: &ViewConfig) -> String {
    js::to_json(config)
}

/// 去掉用到某一列的条件。删空的组一起去掉。
fn strip_group(group: &FilterGroup, property_id: &str) -> Option<FilterGroup> {
    let items: Vec<_> = group
        .items
        .iter()
        .filter_map(|item| match item {
            FilterNode::Group(child) => strip_group(child, property_id).map(FilterNode::Group),
            FilterNode::Leaf(leaf) => (leaf.property_id != property_id).then(|| item.clone()),
        })
        .collect();
    (!items.is_empty()).then_some(FilterGroup { op: group.op, items })
}

/// 删列以后的视图。
pub fn view_without_property(mut config: ViewConfig, property_id: &str) -> ViewConfig {
    config.filters.retain(|filter| filter.property_id != property_id);
    config.sorts.retain(|sort| sort.property_id != property_id);
    for column in [&mut config.group_property_id, &mut config.cover_property_id, &mut config.date_property_id].into_iter().flatten() {
        column.take_if(|id| id == property_id);
    }
    if let Some(tree) = &mut config.filter {
        *tree = tree.as_ref().and_then(|tree| strip_group(tree, property_id));
    }
    config
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::table_cases::{check, list, load, properties, text};

    #[test]
    fn parsing_reading_and_removing_columns_match_the_cases() {
        let cases = load(include_str!("views_cases.json"));
        let columns = properties(&cases);
        for case in list(&cases, "parse") {
            check(case, parse_view_config(&load(text(case, "input")), &columns).map(|config| view_json(&config)));
        }
        for case in list(&cases, "read") {
            assert_eq!(view_json(&read_view_config(&load(text(case, "input")), &columns)), text(case, "ok"));
        }
        for case in list(&cases, "without") {
            let config = parse_view_config(&load(text(case, "input")), &columns).unwrap();
            let got = view_without_property(config, text(case, "id"));
            assert_eq!(view_json(&got), text(case, "ok"), "{} {}", text(case, "id"), text(case, "input"));
        }
    }
}
