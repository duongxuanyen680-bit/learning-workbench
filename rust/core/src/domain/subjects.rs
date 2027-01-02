use crate::dal::preferences::GoalRecord;
use crate::domain::dates::is_calendar_date;
use crate::domain::values::{has_control_character, read_record};
use crate::error::{AppError, Result, invalid};
use crate::js::{self, Object, Value};
use crate::text_enum;
use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

const NAME_LIMIT: usize = 40;

text_enum!(Swatch { Brown = "brown", Red = "red", Orange = "orange", Yellow = "yellow", Green = "green", Blue = "blue", Gray = "gray" });

/// 自动配色按建立顺序轮流使用，不含灰色。
const AUTO_SWATCHES: [Swatch; 6] = [Swatch::Brown, Swatch::Red, Swatch::Orange, Swatch::Yellow, Swatch::Green, Swatch::Blue];

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum SubjectPaint {
    Auto {
        swatch: Swatch,
    },
    Manual {
        swatch: Swatch,
    },
    /// 存了认不出的颜色。
    Default {},
}

fn paint_of(seq: i64, stored: Option<&str>) -> SubjectPaint {
    match stored {
        None => SubjectPaint::Auto {
            swatch: usize::try_from(seq.rem_euclid(6)).ok().and_then(|at| AUTO_SWATCHES.get(at)).copied().unwrap_or(Swatch::Brown),
        },
        Some(text) => Swatch::parse(text).map_or(SubjectPaint::Default {}, |swatch| SubjectPaint::Manual { swatch }),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SubjectName {
    pub name: String,
    /// 判断重名用：全角、大小写不同也算同名。
    pub key: String,
}

/// 库里的一个科目。
#[derive(Debug, Clone)]
pub struct StoredSubject {
    pub id: String,
    pub name: String,
    pub color_seq: i64,
    pub color: Option<String>,
    pub item_count: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubjectPublic {
    pub id: String,
    pub name: String,
    pub color_seq: i64,
    pub paint: SubjectPaint,
    pub item_count: i64,
}

impl From<StoredSubject> for SubjectPublic {
    fn from(row: StoredSubject) -> Self {
        let paint = paint_of(row.color_seq, row.color.as_deref());
        Self { id: row.id, name: row.name, color_seq: row.color_seq, paint, item_count: row.item_count }
    }
}

/// 外层 None 表示不改；`color` 内层 None 表示改回自动配色。
#[derive(Debug, Default)]
pub struct SubjectPatch {
    pub name: Option<SubjectName>,
    pub color: Option<Option<Swatch>>,
}

fn coded(code: &'static str, message: &'static str) -> AppError {
    AppError::Validation { code, message: message.into() }
}

fn name_required() -> AppError {
    coded("name_required", "Name is required")
}

fn goal_incomplete() -> AppError {
    coded("goal_incomplete", "Goal needs both fields")
}

pub fn subject_name(input: &str) -> Result<SubjectName> {
    let name = js::trim(input);
    if name.is_empty() {
        return Err(name_required());
    }
    let normalized: String = name.nfkc().collect();
    if has_control_character(&normalized) {
        return Err(coded("name_invalid_chars", "Name has control characters"));
    }
    if js::code_points(&normalized) > NAME_LIMIT {
        return Err(coded("name_too_long", "Name is too long"));
    }
    let key = name.replace('\u{3000}', " ").nfkc().collect::<String>().to_lowercase();
    Ok(SubjectName { name: name.to_owned(), key })
}

/// None 表示清除目标。
pub fn parse_goal(value: &Value) -> Result<Option<GoalRecord>> {
    let body = value.as_object().filter(|body| body.len() == 2).ok_or_else(goal_incomplete)?;
    let text = |key| body.get(key).and_then(Value::as_str).ok_or_else(goal_incomplete);
    let (name, on) = (text("goal_name")?, text("goal_on")?);
    match (js::trim(name).is_empty(), on.is_empty()) {
        (true, true) => Ok(None),
        (false, false) if is_calendar_date(on) => Ok(Some(GoalRecord { name: subject_name(name)?.name, on: on.to_owned() })),
        (false, false) => Err(coded("goal_date_invalid", "Goal date is invalid")),
        _ => Err(goal_incomplete()),
    }
}

fn name_field(body: &Object) -> Result<SubjectName> {
    subject_name(body.get("name").and_then(Value::as_str).ok_or_else(name_required)?)
}

pub fn parse_subject_create(value: &Value) -> Result<SubjectName> {
    name_field(value.as_object().filter(|body| body.len() == 1).ok_or_else(name_required)?)
}

pub fn parse_subject_patch(value: &Value) -> Result<SubjectPatch> {
    let body = read_record(value, "Invalid subject")?;
    if body.is_empty() || body.keys().any(|key| key != "name" && key != "color") {
        return invalid("Invalid subject");
    }
    // 名称先检查：两项都不对时报名称的错。
    let name = body.has("name").then(|| name_field(body)).transpose()?;
    let color = match body.get("color") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(value) => {
            let swatch = value.as_str().and_then(Swatch::parse);
            Some(Some(swatch.ok_or_else(|| coded("color_invalid", "Color is invalid"))?))
        }
    };
    Ok(SubjectPatch { name, color })
}
