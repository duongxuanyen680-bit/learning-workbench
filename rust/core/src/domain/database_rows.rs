//! 表格查询：按视图筛选、排序，换成接口返回的行。一次可能处理几千行。

use crate::domain::cells::{CellValue, ComputedRow, PublicCell, RowCells};
use crate::domain::properties::{DatabaseProperty, PropertyType, ValueKind};
use crate::domain::views::{Direction, FilterNode, FilterOp, FilterValue, ViewConfig, ViewFilter};
use crate::js;
use serde::{Serialize, Serializer};
use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::mem::discriminant;

/// 从库里读出的一行。
#[derive(Debug, Clone)]
pub struct LoadedRow {
    pub id: String,
    pub title: String,
    pub sort_key: String,
    pub created_at: String,
    pub updated_at: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub cells: RowCells,
}

/// 接口返回的一行。`cells` 按列的顺序。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseQueryRow {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(serialize_with = "as_map")]
    pub cells: Vec<(String, Option<PublicCell>)>,
}

impl DatabaseQueryRow {
    pub fn cell(&self, property_id: &str) -> Option<&PublicCell> {
        self.cells.iter().find(|(id, _)| id == property_id)?.1.as_ref()
    }
}

fn as_map<S: Serializer>(cells: &[(String, Option<PublicCell>)], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_map(cells.iter().map(|(id, cell)| (id, cell)))
}

/// 值要现算的列。
fn is_computed(kind: PropertyType) -> bool {
    matches!(kind, PropertyType::Relation | PropertyType::Formula | PropertyType::Rollup)
}

/// 一个条件要做的检查。
enum Test<'a> {
    /// 这一列是不是空的。
    Empty(bool),
    Checked(bool),
    Day(Ordering, &'a str),
    Number(Ordering, f64),
    TextEquals(&'a str),
    /// 文字里包含，或者多选里选了。
    Contains(&'a str),
    Is(&'a str),
    IsNot(&'a str),
    Never,
}

fn compile_test<'a>(property: &DatabaseProperty, filter: &'a ViewFilter) -> Test<'a> {
    let operator = filter.operator;
    let Some(&(_, kind)) = property.kind().operators().iter().find(|(name, _)| *name == operator) else {
        return Test::Never;
    };
    let order = match operator {
        "on" | "eq" => Ordering::Equal,
        "before" | "lt" => Ordering::Less,
        _ => Ordering::Greater,
    };
    match (kind, &filter.value) {
        (ValueKind::None, _) => Test::Empty(operator == "is_empty"),
        (ValueKind::Boolean, Some(FilterValue::Bool(checked))) => Test::Checked(*checked),
        (ValueKind::Date, Some(FilterValue::Text(day))) => Test::Day(order, day),
        (ValueKind::Number, Some(FilterValue::Number(number))) => Test::Number(order, *number),
        (ValueKind::Text, Some(FilterValue::Text(text))) if operator == "equals" => Test::TextEquals(text),
        (ValueKind::Text | ValueKind::Option, Some(FilterValue::Text(text))) => match operator {
            "is" => Test::Is(text),
            "is_not" => Test::IsNot(text),
            _ => Test::Contains(text),
        },
        _ => Test::Never,
    }
}

/// 解析好的筛选树：列和操作只查一次。
enum Node<'a> {
    Leaf(&'a DatabaseProperty, Test<'a>),
    All(Vec<Node<'a>>),
    Any(Vec<Node<'a>>),
    /// 条件指向的列不存在。
    Never,
}

type Columns<'a> = HashMap<&'a str, &'a DatabaseProperty>;

fn compile_leaf<'a>(columns: &Columns<'a>, filter: &'a ViewFilter) -> Node<'a> {
    columns.get(filter.property_id.as_str()).map_or(Node::Never, |property| Node::Leaf(property, compile_test(property, filter)))
}

fn compile_node<'a>(columns: &Columns<'a>, node: &'a FilterNode) -> Node<'a> {
    match node {
        FilterNode::Leaf(filter) => compile_leaf(columns, filter),
        FilterNode::Group(group) => {
            let items = group.items.iter().map(|item| compile_node(columns, item)).collect();
            if group.op == FilterOp::Or { Node::Any(items) } else { Node::All(items) }
        }
    }
}

impl Node<'_> {
    fn matches(&self, row: &LoadedRow, computed: Option<&ComputedRow>) -> bool {
        match self {
            Self::Leaf(property, test) if is_computed(property.kind()) => computed_matches(test, computed_value(computed, property)),
            Self::Leaf(property, test) => stored_matches(test, row, property),
            Self::All(items) => items.iter().all(|item| item.matches(row, computed)),
            Self::Any(items) => items.iter().any(|item| item.matches(row, computed)),
            Self::Never => false,
        }
    }
}

fn computed_value<'a>(computed: Option<&'a ComputedRow>, property: &DatabaseProperty) -> Option<&'a PublicCell> {
    computed?.get(&property.id)?.as_ref()
}

fn computed_is_empty(value: Option<&PublicCell>) -> bool {
    match value {
        None | Some(PublicCell::Error { .. }) => true,
        Some(PublicCell::Text(text)) => text.is_empty(),
        Some(PublicCell::Strings(items)) => items.is_empty(),
        Some(PublicCell::Links(links)) => links.is_empty(),
        Some(PublicCell::Number(_) | PublicCell::Bool(_) | PublicCell::File { .. }) => false,
    }
}

fn computed_matches(test: &Test<'_>, value: Option<&PublicCell>) -> bool {
    match (test, value) {
        (Test::Empty(empty), _) => computed_is_empty(value) == *empty,
        (Test::Number(order, wanted), Some(PublicCell::Number(number))) => number.partial_cmp(wanted) == Some(*order),
        (Test::TextEquals(wanted), Some(PublicCell::Text(text))) => text == wanted,
        (Test::Contains(wanted), Some(PublicCell::Text(text))) => text.contains(wanted),
        _ => false,
    }
}

/// 存下来的值是否为空。勾选和时间列总有值。
fn is_empty(row: &LoadedRow, property: &DatabaseProperty) -> bool {
    if matches!(property.kind(), PropertyType::Checkbox | PropertyType::CreatedTime | PropertyType::EditedTime) {
        return false;
    }
    match row.cells.get(&property.id) {
        None => true,
        Some(CellValue::Relation(ids) | CellValue::Options(ids)) => ids.is_empty(),
        Some(_) => false,
    }
}

fn checked(row: &LoadedRow, property: &DatabaseProperty) -> bool {
    matches!(row.cells.get(&property.id), Some(CellValue::Checkbox(true)))
}

/// 这一行在日期列上是哪一天。创建和编辑时间按 UTC 取日。
fn row_day<'a>(row: &'a LoadedRow, property: &DatabaseProperty) -> Option<Cow<'a, str>> {
    match property.kind() {
        PropertyType::CreatedTime => Some(js::utc_day(row.created_at_ms).into()),
        PropertyType::EditedTime => Some(js::utc_day(row.updated_at_ms).into()),
        _ => match row.cells.get(&property.id)? {
            CellValue::Date(day) => Some(day.into()),
            _ => None,
        },
    }
}

fn stored_matches(test: &Test<'_>, row: &LoadedRow, property: &DatabaseProperty) -> bool {
    match test {
        Test::Empty(empty) => is_empty(row, property) == *empty,
        Test::Checked(wanted) => checked(row, property) == *wanted,
        Test::Day(order, wanted) => row_day(row, property).is_some_and(|day| js::compare(&day, wanted) == *order),
        _ if is_empty(row, property) => matches!(test, Test::IsNot(_)),
        _ => match (test, row.cells.get(&property.id)) {
            (Test::TextEquals(wanted), Some(CellValue::Text(text))) => text == wanted,
            (Test::Contains(wanted), Some(CellValue::Text(text))) => text.contains(wanted),
            (Test::Contains(wanted), Some(CellValue::Options(ids))) => ids.iter().any(|id| id == wanted),
            (Test::Number(order, wanted), Some(CellValue::Number(number))) => number.partial_cmp(wanted) == Some(*order),
            (Test::Is(wanted), Some(CellValue::Option(id))) => id == wanted,
            (Test::IsNot(wanted), Some(CellValue::Option(id))) => id != wanted,
            _ => false,
        },
    }
}

/// 一行在一个排序列上的值，每行只算一次。
enum Key<'a> {
    Empty,
    Number(f64),
    Text(Cow<'a, str>),
    Bool(bool),
}

impl<'a> Key<'a> {
    fn text(text: impl Into<Cow<'a, str>>) -> Self {
        Self::Text(text.into())
    }

    /// 空文字当作没有值。
    fn non_empty(text: String) -> Self {
        if text.is_empty() { Self::Empty } else { Self::text(text) }
    }

    fn computed(value: Option<&'a PublicCell>) -> Self {
        match value {
            Some(PublicCell::Number(number)) => Self::Number(*number),
            Some(PublicCell::Bool(flag)) => Self::Bool(*flag),
            Some(PublicCell::Text(text)) if !text.is_empty() => Self::text(text),
            Some(PublicCell::Strings(items)) => Self::non_empty(items.join("、")),
            Some(PublicCell::Links(links)) => Self::non_empty(links.iter().map(|link| link.title.as_str()).collect::<Vec<_>>().join("、")),
            _ => Self::Empty,
        }
    }

    fn of(row: &'a LoadedRow, property: &'a DatabaseProperty, computed: Option<&'a ComputedRow>) -> Self {
        if is_computed(property.kind()) {
            return Self::computed(computed_value(computed, property));
        }
        if is_empty(row, property) {
            return Self::Empty;
        }
        match property.kind() {
            PropertyType::CreatedTime => return Self::Number(row.created_at_ms as f64),
            PropertyType::EditedTime => return Self::Number(row.updated_at_ms as f64),
            PropertyType::Checkbox => return Self::Bool(checked(row, property)),
            _ => {}
        }
        let name = |id: &'a String| property.option(id).map_or(id.as_str(), |option| option.name.as_str());
        match row.cells.get(&property.id) {
            None => Self::Empty,
            Some(CellValue::Number(number)) => Self::Number(*number),
            Some(CellValue::Checkbox(flag)) => Self::Bool(*flag),
            Some(CellValue::Text(text) | CellValue::Date(text)) => Self::text(text),
            Some(CellValue::Option(id)) => Self::text(name(id)),
            Some(CellValue::Options(ids)) => Self::text(ids.iter().map(name).collect::<Vec<_>>().join(",")),
            Some(CellValue::File { file_id, name }) => Self::text(name.as_ref().unwrap_or(file_id)),
            Some(CellValue::Relation(ids)) => Self::non_empty(ids.join("、")),
        }
    }

    /// 空值不管升降序都排在最后。种类不同的两个值算相等，交给下一个排序条件。
    fn compare(&self, other: &Self, direction: Direction) -> Ordering {
        let order = match (self, other) {
            (Self::Empty, Self::Empty) => return Ordering::Equal,
            (Self::Empty, _) => return Ordering::Greater,
            (_, Self::Empty) => return Ordering::Less,
            (Self::Number(left), Self::Number(right)) => left.partial_cmp(right).unwrap_or(Ordering::Equal),
            (Self::Bool(left), Self::Bool(right)) => left.cmp(right),
            (Self::Text(left), Self::Text(right)) => js::compare(left, right),
            _ => Ordering::Equal,
        };
        if direction == Direction::Desc { order.reverse() } else { order }
    }
}

struct Keyed<'r, 'k> {
    row: &'r LoadedRow,
    keys: Vec<Key<'k>>,
}

/// 某个排序列上混着几种值或者有 NaN 时，比较结果前后不一致，标准库的排序可能崩溃。
fn is_consistent(rows: &[Keyed<'_, '_>], column: usize) -> bool {
    let mut kinds = rows.iter().filter_map(|row| row.keys.get(column)).filter(|key| !matches!(key, Key::Empty));
    let Some(first) = kinds.next() else { return true };
    std::iter::once(first)
        .chain(kinds)
        .all(|key| discriminant(key) == discriminant(first) && !matches!(key, Key::Number(number) if number.is_nan()))
}

/// 网页端对短数组用的排序：先认出开头已经有序的一段，其余逐个二分插入。
/// 比较结果不一致时也能给出和它一样的顺序（超过 63 行时不保证）。
fn insertion_sort<T>(items: &mut [T], compare: impl Fn(&T, &T) -> Ordering) {
    let less = |items: &[T], a: usize, b: usize| items.get(a).zip(items.get(b)).is_some_and(|(a, b)| compare(a, b) == Ordering::Less);
    let descending = less(items, 1, 0);
    let run = (2..items.len()).find(|&at| less(items, at, at - 1) != descending).unwrap_or(items.len());
    if let Some(head) = items.get_mut(..run).filter(|_| descending) {
        head.reverse();
    }
    for next in run..items.len() {
        let (mut low, mut high) = (0, next);
        while low < high {
            let middle = low + (high - low) / 2;
            if less(items, next, middle) {
                high = middle;
            } else {
                low = middle + 1;
            }
        }
        if let Some(moved) = items.get_mut(low..=next) {
            moved.rotate_right(1);
        }
    }
}

/// 视图里看得到的行，按视图的顺序。`computed` 以行编号为键。
pub fn order_rows<'a>(
    rows: &'a [LoadedRow],
    properties: &[DatabaseProperty],
    config: &ViewConfig,
    computed: &HashMap<String, ComputedRow>,
) -> Vec<&'a LoadedRow> {
    let columns: Columns = properties.iter().map(|property| (property.id.as_str(), property)).collect();
    let filter = match &config.filter {
        Some(Some(group)) => {
            let items = group.items.iter().map(|item| compile_node(&columns, item)).collect();
            if group.op == FilterOp::Or { Node::Any(items) } else { Node::All(items) }
        }
        _ => Node::All(config.filters.iter().map(|filter| compile_leaf(&columns, filter)).collect()),
    };
    let sorts: Vec<_> = config.sorts.iter().filter_map(|sort| Some((*columns.get(sort.property_id.as_str())?, sort.direction))).collect();
    let mut kept: Vec<Keyed> = rows
        .iter()
        .filter_map(|row| {
            let computed = computed.get(&row.id);
            filter.matches(row, computed).then(|| Keyed { row, keys: sorts.iter().map(|(p, _)| Key::of(row, p, computed)).collect() })
        })
        .collect();
    let compare = |left: &Keyed, right: &Keyed| {
        let by_column = sorts
            .iter()
            .zip(left.keys.iter().zip(&right.keys))
            .map(|((_, direction), (a, b))| a.compare(b, *direction))
            .fold(Ordering::Equal, Ordering::then);
        // 手动顺序只在没有排序条件时起作用。
        let manual = if config.sorts.is_empty() { left.row.sort_key.cmp(&right.row.sort_key) } else { Ordering::Equal };
        by_column.then(manual).then_with(|| js::compare(&left.row.id, &right.row.id))
    };
    if (0..sorts.len()).all(|column| is_consistent(&kept, column)) {
        kept.sort_by(compare);
    } else {
        insertion_sort(&mut kept, compare);
    }
    kept.into_iter().map(|keyed| keyed.row).collect()
}

fn public_cell(row: &LoadedRow, property: &DatabaseProperty, computed: Option<&ComputedRow>) -> Option<PublicCell> {
    let cell = row.cells.get(&property.id);
    match property.kind() {
        PropertyType::Relation => Some(match computed_value(computed, property) {
            Some(value @ (PublicCell::Strings(_) | PublicCell::Links(_))) => value.clone(),
            _ => PublicCell::Links(Vec::new()),
        }),
        PropertyType::Formula | PropertyType::Rollup => computed_value(computed, property).cloned(),
        PropertyType::CreatedTime => Some(PublicCell::Text(row.created_at.clone())),
        PropertyType::EditedTime => Some(PublicCell::Text(row.updated_at.clone())),
        PropertyType::Checkbox => Some(PublicCell::Bool(checked(row, property))),
        PropertyType::MultiSelect => Some(PublicCell::Strings(match cell {
            Some(CellValue::Options(ids)) => ids.clone(),
            _ => Vec::new(),
        })),
        _ => Some(match cell? {
            CellValue::Text(text) | CellValue::Option(text) | CellValue::Date(text) => PublicCell::Text(text.clone()),
            CellValue::Number(number) => PublicCell::Number(*number),
            CellValue::Options(ids) => PublicCell::Strings(ids.clone()),
            CellValue::Checkbox(flag) => PublicCell::Bool(*flag),
            CellValue::Relation(_) => PublicCell::Strings(Vec::new()),
            CellValue::File { file_id, name } => PublicCell::File { file_id: file_id.clone(), name: name.clone() },
        }),
    }
}

pub fn to_public_row(row: &LoadedRow, properties: &[DatabaseProperty], computed: Option<&ComputedRow>) -> DatabaseQueryRow {
    DatabaseQueryRow {
        id: row.id.clone(),
        title: row.title.clone(),
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
        cells: properties.iter().map(|property| (property.id.clone(), public_cell(row, property, computed))).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::table_cases::{list, load, properties, public_cell, text};
    use crate::domain::views::parse_view_config;
    use crate::js::{Object, Value};

    fn cell(value: &Value) -> CellValue {
        let string = |key| text(value, key).to_owned();
        let ids = |key| list(value, key).iter().filter_map(Value::as_str).map(str::to_owned).collect();
        match text(value, "kind") {
            "text" => CellValue::Text(string("text")),
            "number" => CellValue::Number(value.get("number").and_then(Value::as_f64).unwrap()),
            "option" => CellValue::Option(string("optionId")),
            "options" => CellValue::Options(ids("optionIds")),
            "date" => CellValue::Date(string("date")),
            "checkbox" => CellValue::Checkbox(value.get("checked").and_then(Value::as_bool).unwrap()),
            "relation" => CellValue::Relation(ids("pageIds")),
            _ => CellValue::File { file_id: string("fileId"), name: value.get("name").and_then(Value::as_str).map(str::to_owned) },
        }
    }

    fn object<'a>(value: &'a Value, key: &str) -> &'a Object {
        value.get(key).and_then(Value::as_object).unwrap()
    }

    fn dataset(value: &Value) -> (Vec<LoadedRow>, HashMap<String, ComputedRow>) {
        let millis = |row: &Value, key| row.get(key).and_then(Value::as_f64).unwrap() as i64;
        let rows = list(value, "rows")
            .iter()
            .map(|row| LoadedRow {
                id: text(row, "id").into(),
                title: text(row, "title").into(),
                sort_key: text(row, "sortKey").into(),
                created_at: text(row, "createdAt").into(),
                updated_at: text(row, "updatedAt").into(),
                created_at_ms: millis(row, "createdAtMs"),
                updated_at_ms: millis(row, "updatedAtMs"),
                cells: object(row, "cells").iter().map(|(id, value)| (id.into(), cell(value))).collect(),
            })
            .collect();
        let computed = object(value, "computed")
            .iter()
            .map(|(id, values)| {
                let values = values.as_object().unwrap().iter().map(|(key, value)| (key.into(), public_cell(value))).collect();
                (id.into(), values)
            })
            .collect();
        (rows, computed)
    }

    #[test]
    fn filtering_sorting_and_public_rows_match_the_cases() {
        let cases = load(include_str!("database_rows_cases.json"));
        let columns = properties(&cases);
        let datasets: Vec<_> = list(&cases, "datasets").iter().map(|data| dataset(&load(data.as_str().unwrap()))).collect();
        for case in list(&cases, "order") {
            let (rows, computed) = &datasets[case.get("dataset").and_then(Value::as_f64).unwrap() as usize];
            let config = parse_view_config(&load(text(case, "config")), &columns).unwrap();
            let kept: Vec<_> = columns.iter().filter(|column| column.id != text(case, "drop")).cloned().collect();
            let ids: Vec<_> = order_rows(rows, &kept, &config, computed).iter().map(|row| row.id.as_str()).collect();
            assert_eq!(ids.join(","), text(case, "ok"), "{}", js::to_json(case));
        }
        for ((rows, computed), expected) in datasets.iter().zip(list(&cases, "publicRows")) {
            let got: Vec<_> = rows.iter().take(12).map(|row| to_public_row(row, &columns, computed.get(&row.id))).collect();
            assert_eq!(js::to_json(&got), expected.as_str().unwrap());
        }
    }
}
