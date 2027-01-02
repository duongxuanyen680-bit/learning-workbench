//! 表格和 CSV 互转。以 `=`、`+`、`@` 这类字符开头的单元格加一个撇号，避免表格软件当公式执行。

use crate::domain::cells::{EncodedCell, PublicCell, encode_cell};
use crate::domain::database_rows::DatabaseQueryRow;
use crate::domain::pages::parse_page_title;
use crate::domain::properties::{DatabaseProperty, PropertyType};
use crate::error::{Result, invalid};
use crate::js::{self, Value};
use std::collections::{HashMap, HashSet};

pub const MAX_IMPORT_TEXT_BYTES: usize = 1_000_000;
const MAX_CSV_ROWS: usize = 1000;
const MAX_CSV_COLUMNS: usize = 40;
const TITLE_COLUMN: &str = "标题";
const BAD_VALUE: &str = "Invalid property value";
/// 说明哪些列导出后不能原样导回。
pub const CSV_EXPORT_NOTE: &str =
    "关联、汇总、公式、创建时间、编辑时间和文件列是计算结果。导入不写回这些列，列名保持不变，导回后由源列重算。";

#[derive(Debug, Clone, PartialEq)]
pub struct CsvPlannedCell {
    pub property_id: String,
    /// 要存的 JSON，None 表示清空。
    pub json: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CsvPlannedRow {
    pub title: String,
    pub cells: Vec<CsvPlannedCell>,
}

enum Column<'a> {
    Title,
    Ignore,
    Value(&'a DatabaseProperty),
}

/// 导入时不写回的列。
fn ignored(kind: PropertyType) -> bool {
    !kind.writable() || matches!(kind, PropertyType::Relation | PropertyType::File)
}

/// 表头。第一列是标题，重名的列依次加 `_2`、`_3`。
fn column_names(properties: &[DatabaseProperty]) -> Vec<String> {
    let mut used = HashSet::from([TITLE_COLUMN.to_owned()]);
    let mut names = vec![TITLE_COLUMN.to_owned()];
    for property in properties {
        let mut name = property.name.clone();
        let mut suffix = 2;
        while !used.insert(name.clone()) {
            name = format!("{}_{suffix}", property.name);
            suffix += 1;
        }
        names.push(name);
    }
    names
}

pub fn database_to_csv(properties: &[DatabaseProperty], rows: &[DatabaseQueryRow]) -> String {
    let mut out = String::new();
    push_line(&mut out, column_names(properties).iter().map(String::as_str));
    for row in rows {
        let fields: Vec<String> = properties.iter().map(|property| display_cell(property, row.cell(&property.id))).collect();
        push_line(&mut out, std::iter::once(row.title.as_str()).chain(fields.iter().map(String::as_str)));
    }
    out
}

fn push_line<'a>(out: &mut String, fields: impl Iterator<Item = &'a str>) {
    for (at, field) in fields.enumerate() {
        if at > 0 {
            out.push(',');
        }
        let prefix = if needs_prefix(field) { "'" } else { "" };
        if field.contains([',', '"', '\r', '\n']) {
            out.extend(["\"", prefix, &field.replace('"', "\"\""), "\""]);
        } else {
            out.extend([prefix, field]);
        }
    }
    out.push_str("\r\n");
}

fn display_cell(property: &DatabaseProperty, value: Option<&PublicCell>) -> String {
    let kind = property.kind();
    if kind == PropertyType::Checkbox {
        return matches!(value, Some(PublicCell::Bool(true))).to_string();
    }
    let option_name = |id: &str| property.option(id).map(|option| option.name.as_str());
    let text = match (kind, value) {
        (PropertyType::Select | PropertyType::Status, Some(PublicCell::Text(id))) => option_name(id).map(str::to_owned),
        (PropertyType::MultiSelect, Some(PublicCell::Strings(ids))) => {
            Some(ids.iter().filter_map(|id| option_name(id)).collect::<Vec<_>>().join("; "))
        }
        (PropertyType::Relation, Some(PublicCell::Links(links))) => {
            Some(links.iter().map(|link| link.title.as_str()).collect::<Vec<_>>().join("; "))
        }
        (PropertyType::File, Some(PublicCell::File { name, .. })) => name.clone(),
        (PropertyType::Select | PropertyType::Status | PropertyType::MultiSelect | PropertyType::Relation | PropertyType::File, _) => None,
        (_, Some(PublicCell::Text(text))) => Some(text.clone()),
        (_, Some(PublicCell::Number(number))) => Some(js::number_to_string(*number)),
        (_, Some(PublicCell::Bool(flag))) => Some(flag.to_string()),
        _ => None,
    };
    text.unwrap_or_default()
}

/// 读出每一行要写入的标题和值。任何一处不合格就整个拒绝。
pub fn plan_csv_import(text: &str, properties: &[DatabaseProperty]) -> Result<Vec<CsvPlannedRow>> {
    let mut records = parse_csv(text)?.into_iter();
    let Some(header) = records.next() else { return invalid("CSV line 1: missing header") };
    if header.len() > MAX_CSV_COLUMNS {
        return invalid("Too many columns");
    }
    if records.len() > MAX_CSV_ROWS {
        return invalid("Too many rows");
    }
    let columns = columns_for(&header, properties)?;
    records
        .map(|record| {
            if record.len() > header.len() {
                return invalid("Unknown column");
            }
            let mut title = "";
            let mut cells = Vec::new();
            let fields = record.iter().map(String::as_str).chain(std::iter::repeat(""));
            for (column, raw) in columns.iter().zip(fields) {
                match column {
                    Column::Title => title = raw,
                    Column::Ignore => {}
                    Column::Value(property) => cells.push(planned_cell(property, raw)?),
                }
            }
            Ok(CsvPlannedRow { title: parse_page_title(Some(&Value::from(title)))?, cells })
        })
        .collect()
}

fn columns_for<'a>(header: &[String], properties: &'a [DatabaseProperty]) -> Result<Vec<Column<'a>>> {
    let by_name: HashMap<String, &DatabaseProperty> = column_names(properties).into_iter().skip(1).zip(properties).collect();
    let mut seen = HashSet::new();
    header
        .iter()
        .map(|name| {
            if !seen.insert(name) {
                return invalid("Duplicate column");
            }
            if name == TITLE_COLUMN {
                return Ok(Column::Title);
            }
            match by_name.get(name) {
                Some(property) if ignored(property.kind()) => Ok(Column::Ignore),
                Some(property) => Ok(Column::Value(property)),
                None => invalid("Unknown column"),
            }
        })
        .collect()
}

fn planned_cell(property: &DatabaseProperty, raw: &str) -> Result<CsvPlannedCell> {
    let json = match encode_cell(property, &cell_input(property, raw)?)? {
        EncodedCell::Clear => None,
        EncodedCell::Write { json, .. } => Some(json),
    };
    Ok(CsvPlannedCell { property_id: property.id.clone(), json })
}

/// 把单元格文字换成接口写值时用的 JSON 值。
fn cell_input(property: &DatabaseProperty, raw: &str) -> Result<Value> {
    let option_id = |name: &str| match property.config.options().iter().find(|option| option.name == name) {
        Some(option) => Ok(Value::from(option.id.as_str())),
        None => invalid(BAD_VALUE),
    };
    Ok(match property.kind() {
        PropertyType::Checkbox => match raw {
            "" | "false" => false.into(),
            "true" => true.into(),
            _ => return invalid(BAD_VALUE),
        },
        _ if raw.is_empty() => Value::Null,
        PropertyType::Number => match raw.parse::<f64>() {
            Ok(number) if is_plain_number(raw) => number.into(),
            _ => return invalid(BAD_VALUE),
        },
        PropertyType::Select | PropertyType::Status => option_id(raw)?,
        PropertyType::MultiSelect => raw.split("; ").filter(|name| !name.is_empty()).map(option_id).collect::<Result<Vec<_>>>()?.into(),
        _ => raw.into(),
    })
}

/// `/^-?(?:\d+(?:\.\d*)?|\.\d+)$/`
fn is_plain_number(text: &str) -> bool {
    let digits = text.strip_prefix('-').unwrap_or(text);
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    let all_digits = |part: &str| part.bytes().all(|b| b.is_ascii_digit());
    (!whole.is_empty() || !fraction.is_empty()) && all_digits(whole) && all_digits(fraction)
}

/// 去掉开头的撇号以后是不是危险的开头。这样 `'=x`、`'-3` 这类原文也能原样来回。
fn needs_prefix(value: &str) -> bool {
    let rest = value.trim_start_matches('\'');
    match rest.chars().next() {
        Some('-') => !is_plain_number(rest),
        Some(first) => matches!(first, '=' | '+' | '@' | '\t' | '\r'),
        None => false,
    }
}

fn unescape(field: String) -> String {
    match field.strip_prefix('\'') {
        Some(rest) if needs_prefix(rest) => rest.to_owned(),
        _ => field,
    }
}

/// 正在读的字段处于哪一步。
#[derive(PartialEq)]
enum Field {
    Empty,
    Plain,
    Quoted { since: usize },
    Closed,
}

fn parse_csv(text: &str) -> Result<Vec<Vec<String>>> {
    let reject = |line: usize, detail: &str| invalid(format!("CSV line {line}: {detail}"));
    let mut chars = text.strip_prefix('\u{feff}').unwrap_or(text).chars().peekable();
    let (mut rows, mut row, mut field) = (Vec::new(), Vec::new(), String::new());
    let (mut state, mut line) = (Field::Empty, 1);
    while let Some(c) = chars.next() {
        if let Field::Quoted { .. } = state {
            if c == '"' && chars.next_if_eq(&'"').is_none() {
                state = Field::Closed;
            } else {
                line += usize::from(c == '\n');
                field.push(c);
            }
            continue;
        }
        match c {
            ',' | '\r' | '\n' => {
                row.push(unescape(std::mem::take(&mut field)));
                state = Field::Empty;
                if c != ',' {
                    if c == '\r' {
                        chars.next_if_eq(&'\n');
                    }
                    line += 1;
                    rows.push(std::mem::take(&mut row));
                }
            }
            _ if state == Field::Closed => return reject(line, "unexpected character after closing quote"),
            '"' if state == Field::Empty => state = Field::Quoted { since: line },
            '"' => return reject(line, "unexpected quote"),
            _ => {
                field.push(c);
                state = Field::Plain;
            }
        }
    }
    if let Field::Quoted { since } = state {
        return reject(since, "unclosed quote");
    }
    if state != Field::Empty || !row.is_empty() {
        row.push(unescape(field));
        rows.push(row);
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::table_cases::{check, list, load, properties, public_cell, text};
    use crate::js::Object;

    fn planned_json(rows: Vec<CsvPlannedRow>) -> String {
        let cell = |cell: CsvPlannedCell| {
            let clear = cell.json.is_none();
            let entries = [("propertyId", Value::from(cell.property_id)), ("clear", clear.into()), ("json", cell.json.into())];
            Value::from(Object::from_iter(entries))
        };
        let row = |row: CsvPlannedRow| {
            let cells: Vec<Value> = row.cells.into_iter().map(cell).collect();
            Value::from(Object::from_iter([("title", Value::from(row.title)), ("cells", cells.into())]))
        };
        let json = js::to_json(&rows.into_iter().map(row).collect::<Vec<_>>());
        // 太长的结果只记行数。
        if js::utf16_len(&json) > 2000 { format!("rows:{}", load(&json).as_array().map_or(0, <[Value]>::len)) } else { json }
    }

    #[test]
    fn export_and_import_match_the_cases() {
        let cases = load(include_str!("csv_cases.json"));
        let columns = properties(&cases);
        assert_eq!(CSV_EXPORT_NOTE, text(&cases, "note"));
        assert_eq!(cases.get("maxBytes").and_then(Value::as_f64), Some(MAX_IMPORT_TEXT_BYTES as f64));

        for case in list(&cases, "exports") {
            let shown: Vec<DatabaseProperty> =
                text(case, "columns").split(',').filter_map(|id| columns.iter().find(|column| column.id == id).cloned()).collect();
            let rows: Vec<DatabaseQueryRow> = list(case, "rows")
                .iter()
                .map(|row| DatabaseQueryRow {
                    id: "r".into(),
                    title: text(row, "title").into(),
                    created_at: String::new(),
                    updated_at: String::new(),
                    cells: row.get("cells").and_then(Value::as_object).unwrap().iter().map(|(id, v)| (id.into(), public_cell(v))).collect(),
                })
                .collect();
            assert_eq!(database_to_csv(&shown, &rows), text(case, "ok"), "{}", js::to_json(case));
        }
        for case in list(&cases, "plan") {
            check(case, plan_csv_import(text(case, "text"), &columns).map(planned_json));
        }
    }
}
