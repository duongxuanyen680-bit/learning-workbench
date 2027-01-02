//! 表格的列：类型、每种类型的设置，以及建列和改列的请求。

use crate::domain::ids::{is_row_id, parse_row_id};
use crate::domain::values::{has_control_character, read_record};
use crate::error::{AppError, Result, invalid, refusals};
use crate::js::{self, Object, Value};
use crate::text_enum;
use serde::ser::{Serialize, SerializeStruct, Serializer};
use std::collections::HashSet;

pub const MAX_PROPERTIES: usize = 40;
pub const MAX_OPTIONS: usize = 100;
const MAX_PROPERTY_NAME: usize = 80;
const BAD_OPTIONS: &str = "Invalid property options";

text_enum!(PropertyType {
    Text = "text",
    Number = "number",
    Select = "select",
    MultiSelect = "multi_select",
    Status = "status",
    Date = "date",
    Checkbox = "checkbox",
    Url = "url",
    Email = "email",
    Phone = "phone",
    File = "file",
    CreatedTime = "created_time",
    EditedTime = "edited_time",
    Relation = "relation",
    Rollup = "rollup",
    Formula = "formula",
});

text_enum!(RollupFn { Count = "count", Sum = "sum", Average = "average", Min = "min", Max = "max", Percent = "percent" });

text_enum!(StatusGroup { Todo = "todo", Doing = "doing", Done = "done" });

/// 筛选条件要带的值的种类。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValueKind {
    None,
    Text,
    Number,
    Option,
    Date,
    Boolean,
}

impl PropertyType {
    pub fn writable(self) -> bool {
        !matches!(self, Self::CreatedTime | Self::EditedTime | Self::Rollup | Self::Formula)
    }

    pub fn has_options(self) -> bool {
        matches!(self, Self::Select | Self::MultiSelect | Self::Status)
    }

    /// 这种列能用的筛选操作和各自要带的值。
    pub fn operators(self) -> &'static [(&'static str, ValueKind)] {
        use ValueKind as V;
        match self {
            Self::Text | Self::Url | Self::Email | Self::Phone => {
                &[("equals", V::Text), ("contains", V::Text), ("is_empty", V::None), ("is_not_empty", V::None)]
            }
            Self::Number => &[("eq", V::Number), ("gt", V::Number), ("lt", V::Number), ("is_empty", V::None)],
            Self::Select | Self::Status => &[("is", V::Option), ("is_not", V::Option), ("is_empty", V::None)],
            Self::MultiSelect => &[("contains", V::Option), ("is_empty", V::None)],
            Self::Date => &[("on", V::Date), ("before", V::Date), ("after", V::Date), ("is_empty", V::None)],
            Self::Checkbox => &[("is", V::Boolean)],
            Self::CreatedTime | Self::EditedTime => &[("on", V::Date), ("before", V::Date), ("after", V::Date)],
            Self::File | Self::Relation => &[("is_empty", V::None), ("is_not_empty", V::None)],
            Self::Rollup | Self::Formula => &[
                ("is_empty", V::None),
                ("is_not_empty", V::None),
                ("eq", V::Number),
                ("gt", V::Number),
                ("lt", V::Number),
                ("equals", V::Text),
                ("contains", V::Text),
            ],
        }
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct PublicOption {
    pub id: String,
    pub name: String,
    /// 只有状态列的选项分组。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<StatusGroup>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationConfig {
    pub target_database_id: String,
    pub two_way: bool,
    pub reverse_property_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RollupConfig {
    pub relation_property_id: String,
    /// 只有计数没有目标列。
    pub target_property_id: Option<String>,
    #[serde(rename = "fn")]
    pub function: RollupFn,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct FormulaConfig {
    pub source: String,
}

/// 一列的类型和它自己的设置。关联、汇总、公式的设置读不出来时为 None。
#[derive(Debug, Clone, PartialEq)]
pub enum PropertyConfig {
    Text,
    Number,
    Select(Vec<PublicOption>),
    MultiSelect(Vec<PublicOption>),
    Status(Vec<PublicOption>),
    Date,
    Checkbox,
    Url,
    Email,
    Phone,
    File,
    CreatedTime,
    EditedTime,
    Relation(Option<RelationConfig>),
    Rollup(Option<RollupConfig>),
    Formula(Option<FormulaConfig>),
}

#[derive(serde::Serialize)]
struct StoredConfig<'a> {
    options: &'a [PublicOption],
    #[serde(skip_serializing_if = "Option::is_none")]
    relation: Option<&'a RelationConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rollup: Option<&'a RollupConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    formula: Option<&'a FormulaConfig>,
}

impl PropertyConfig {
    /// 指定类型的设置。没有选项的类型忽略 `options`，关联、汇总、公式留空。
    pub fn new(kind: PropertyType, options: Vec<PublicOption>) -> Self {
        match kind {
            PropertyType::Text => Self::Text,
            PropertyType::Number => Self::Number,
            PropertyType::Select => Self::Select(options),
            PropertyType::MultiSelect => Self::MultiSelect(options),
            PropertyType::Status => Self::Status(options),
            PropertyType::Date => Self::Date,
            PropertyType::Checkbox => Self::Checkbox,
            PropertyType::Url => Self::Url,
            PropertyType::Email => Self::Email,
            PropertyType::Phone => Self::Phone,
            PropertyType::File => Self::File,
            PropertyType::CreatedTime => Self::CreatedTime,
            PropertyType::EditedTime => Self::EditedTime,
            PropertyType::Relation => Self::Relation(None),
            PropertyType::Rollup => Self::Rollup(None),
            PropertyType::Formula => Self::Formula(None),
        }
    }

    /// 读出存下的设置。不合格的部分当作没有。
    pub fn read(kind: PropertyType, stored: &Value) -> Self {
        match kind {
            PropertyType::Relation => Self::Relation(stored.get("relation").and_then(read_relation)),
            PropertyType::Rollup => Self::Rollup(stored.get("rollup").and_then(read_rollup)),
            PropertyType::Formula => Self::Formula(
                stored
                    .get("formula")
                    .and_then(|formula| formula.get("source")?.as_str())
                    .map(|source| FormulaConfig { source: source.into() }),
            ),
            _ if kind.has_options() => Self::new(kind, read_options(kind, stored).unwrap_or_default()),
            _ => Self::new(kind, Vec::new()),
        }
    }

    pub fn kind(&self) -> PropertyType {
        match self {
            Self::Text => PropertyType::Text,
            Self::Number => PropertyType::Number,
            Self::Select(_) => PropertyType::Select,
            Self::MultiSelect(_) => PropertyType::MultiSelect,
            Self::Status(_) => PropertyType::Status,
            Self::Date => PropertyType::Date,
            Self::Checkbox => PropertyType::Checkbox,
            Self::Url => PropertyType::Url,
            Self::Email => PropertyType::Email,
            Self::Phone => PropertyType::Phone,
            Self::File => PropertyType::File,
            Self::CreatedTime => PropertyType::CreatedTime,
            Self::EditedTime => PropertyType::EditedTime,
            Self::Relation(_) => PropertyType::Relation,
            Self::Rollup(_) => PropertyType::Rollup,
            Self::Formula(_) => PropertyType::Formula,
        }
    }

    pub fn options(&self) -> &[PublicOption] {
        match self {
            Self::Select(options) | Self::MultiSelect(options) | Self::Status(options) => options,
            _ => &[],
        }
    }

    pub fn relation(&self) -> Option<&RelationConfig> {
        if let Self::Relation(relation) = self { relation.as_ref() } else { None }
    }

    pub fn rollup(&self) -> Option<&RollupConfig> {
        if let Self::Rollup(rollup) = self { rollup.as_ref() } else { None }
    }

    pub fn formula(&self) -> Option<&FormulaConfig> {
        if let Self::Formula(formula) = self { formula.as_ref() } else { None }
    }

    /// 存进 `config_json` 的文字。
    pub fn stored_json(&self) -> String {
        js::to_json(&StoredConfig { options: self.options(), relation: self.relation(), rollup: self.rollup(), formula: self.formula() })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DatabaseProperty {
    pub id: String,
    pub name: String,
    pub config: PropertyConfig,
}

impl DatabaseProperty {
    pub fn kind(&self) -> PropertyType {
        self.config.kind()
    }

    pub fn option(&self, id: &str) -> Option<&PublicOption> {
        self.config.options().iter().find(|option| option.id == id)
    }
}

/// 接口里的形状：四种设置的字段总是都在。
impl Serialize for DatabaseProperty {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let mut out = serializer.serialize_struct("DatabaseProperty", 7)?;
        out.serialize_field("id", &self.id)?;
        out.serialize_field("name", &self.name)?;
        out.serialize_field("type", &self.kind())?;
        out.serialize_field("options", self.config.options())?;
        out.serialize_field("relation", &self.config.relation())?;
        out.serialize_field("rollup", &self.config.rollup())?;
        out.serialize_field("formula", &self.config.formula())?;
        out.end()
    }
}

fn read_options(kind: PropertyType, stored: &Value) -> Option<Vec<PublicOption>> {
    let mut seen = HashSet::new();
    let read = |item: &Value| {
        let item = item.as_object()?;
        let id = item.get("id")?.as_str()?;
        let name = item.get("name")?.as_str()?;
        if !is_row_id(id) || !seen.insert(id.to_owned()) || !(1..=MAX_PROPERTY_NAME).contains(&js::code_points(name)) {
            return None;
        }
        let group = if kind == PropertyType::Status {
            Some(StatusGroup::parse(item.get("group")?.as_str()?)?)
        } else if item.has("group") {
            return None;
        } else {
            None
        };
        Some(PublicOption { id: id.into(), name: name.into(), group })
    };
    stored.get("options")?.as_array()?.iter().map(read).collect()
}

fn read_id(value: &Value) -> Option<String> {
    value.as_str().filter(|id| is_row_id(id)).map(str::to_owned)
}

fn read_relation(value: &Value) -> Option<RelationConfig> {
    let two_way = value.get("twoWay")?.as_bool()?;
    let target_database_id = read_id(value.get("targetDatabaseId")?)?;
    let reverse = value.get("reversePropertyId")?;
    let reverse_property_id = if reverse.is_null() { None } else { Some(read_id(reverse)?) };
    Some(RelationConfig { target_database_id, two_way, reverse_property_id })
}

fn read_rollup(value: &Value) -> Option<RollupConfig> {
    let function = RollupFn::parse(value.get("fn")?.as_str()?)?;
    let relation_property_id = read_id(value.get("relationPropertyId")?)?;
    let target = value.get("targetPropertyId")?;
    let target_property_id = match function {
        RollupFn::Count if target.is_null() => None,
        RollupFn::Count => return None,
        _ => Some(read_id(target)?),
    };
    Some(RollupConfig { relation_property_id, target_property_id, function })
}

#[derive(Debug, Clone, PartialEq)]
pub struct OptionDraft {
    /// None 是新选项。
    pub id: Option<String>,
    pub name: String,
    pub group: Option<StatusGroup>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PropertyCreate {
    pub name: String,
    pub spec: NewProperty,
}

#[derive(Debug, Clone, PartialEq)]
pub enum NewProperty {
    /// 关联、汇总、公式以外的类型。没有选项的类型 `options` 为空。
    Plain {
        kind: PropertyType,
        options: Vec<OptionDraft>,
    },
    Relation {
        target_database_id: String,
        two_way: bool,
    },
    Rollup(RollupConfig),
    Formula(FormulaConfig),
}

impl NewProperty {
    pub fn kind(&self) -> PropertyType {
        match self {
            Self::Plain { kind, .. } => *kind,
            Self::Relation { .. } => PropertyType::Relation,
            Self::Rollup(_) => PropertyType::Rollup,
            Self::Formula(_) => PropertyType::Formula,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PropertyPatch {
    pub name: Option<String>,
    pub options: Option<Vec<OptionDraft>>,
    pub link: Option<LinkPatch>,
}

/// 关联、汇总、公式列各自能改的设置。
#[derive(Debug, Clone, PartialEq)]
pub enum LinkPatch {
    Relation { two_way: bool },
    Rollup(RollupConfig),
    Formula(FormulaConfig),
}

fn refused() -> AppError {
    AppError::validation(refusals::PROPERTY)
}

fn parse_name(value: Option<&Value>, message: &'static str) -> Result<String> {
    value
        .and_then(Value::as_str)
        .filter(|name| !has_control_character(name) && (1..=MAX_PROPERTY_NAME).contains(&js::code_points(name)))
        .map(str::to_owned)
        .ok_or_else(|| AppError::validation(message))
}

fn parse_drafts(kind: PropertyType, value: Option<&Value>, creating: bool) -> Result<Vec<OptionDraft>> {
    let Some(value) = value else { return Ok(Vec::new()) };
    let Some(items) = value.as_array().filter(|items| kind.has_options() && items.len() <= MAX_OPTIONS) else {
        return invalid(BAD_OPTIONS);
    };
    items
        .iter()
        .map(|item| {
            let body = read_record(item, BAD_OPTIONS)?;
            let name = parse_name(body.get("name"), BAD_OPTIONS)?;
            let id = match body.get("id").filter(|id| !id.is_null()) {
                Some(_) if creating => return invalid(BAD_OPTIONS),
                Some(id) => Some(parse_row_id(Some(id))?.to_owned()),
                None => None,
            };
            let group = if kind == PropertyType::Status {
                let group = body.get("group").and_then(Value::as_str).and_then(StatusGroup::parse);
                Some(group.ok_or_else(|| AppError::validation(BAD_OPTIONS))?)
            } else if body.has("group") {
                return invalid(BAD_OPTIONS);
            } else {
                None
            };
            Ok(OptionDraft { id, name, group })
        })
        .collect()
}

/// 关联、汇总、公式的请求对象，不接受多余的键。
fn read_link<'a>(value: &'a Value, allowed: &[&str]) -> Result<&'a Object> {
    let body = read_record(value, refusals::PROPERTY)?;
    if body.keys().all(|key| allowed.contains(&key)) { Ok(body) } else { Err(refused()) }
}

fn two_way(body: &Object) -> Result<bool> {
    body.get("twoWay").and_then(Value::as_bool).ok_or_else(refused)
}

fn linked_id(value: Option<&Value>) -> Result<String> {
    value.and_then(read_id).ok_or_else(refused)
}

fn parse_rollup(value: &Value) -> Result<RollupConfig> {
    let body = read_link(value, &["relationPropertyId", "targetPropertyId", "fn"])?;
    let function = body.get("fn").and_then(Value::as_str).and_then(RollupFn::parse).ok_or_else(refused)?;
    let relation_property_id = linked_id(body.get("relationPropertyId"))?;
    let target = body.get("targetPropertyId");
    let target_property_id = match function {
        RollupFn::Count if target.is_some_and(Value::is_null) => None,
        RollupFn::Count => return Err(refused()),
        _ => Some(linked_id(target)?),
    };
    Ok(RollupConfig { relation_property_id, target_property_id, function })
}

fn parse_formula(value: &Value) -> Result<FormulaConfig> {
    let body = read_link(value, &["source"])?;
    let source = body.get("source").and_then(Value::as_str).ok_or_else(refused)?;
    Ok(FormulaConfig { source: source.into() })
}

pub fn parse_property_create(value: &Value) -> Result<PropertyCreate> {
    const BAD_TYPE: &str = "Invalid property type";
    let body = read_record(value, BAD_TYPE)?;
    let kind = body.get("type").and_then(Value::as_str).and_then(PropertyType::parse).ok_or_else(|| AppError::validation(BAD_TYPE))?;
    let [relation, rollup, formula] = ["relation", "rollup", "formula"].map(|key| body.get(key));
    let links = [relation, rollup, formula].iter().flatten().count();
    if links > 1 {
        return Err(refused());
    }
    let options = parse_drafts(kind, body.get("options"), true)?;
    let name = parse_name(body.get("name"), "Invalid property name")?;
    let spec = match kind {
        PropertyType::Relation => {
            let body = read_link(relation.ok_or_else(refused)?, &["targetDatabaseId", "twoWay"])?;
            let two_way = two_way(body)?;
            NewProperty::Relation { target_database_id: linked_id(body.get("targetDatabaseId"))?, two_way }
        }
        PropertyType::Rollup => NewProperty::Rollup(parse_rollup(rollup.ok_or_else(refused)?)?),
        PropertyType::Formula => NewProperty::Formula(parse_formula(formula.ok_or_else(refused)?)?),
        _ if links > 0 => return Err(refused()),
        _ => NewProperty::Plain { kind, options },
    };
    Ok(PropertyCreate { name, spec })
}

pub fn parse_property_patch(kind: PropertyType, value: &Value) -> Result<PropertyPatch> {
    let body = read_record(value, refusals::PROPERTY)?;
    let name = body.get("name").map(|name| parse_name(Some(name), "Invalid property name")).transpose()?;
    let options = match body.get("options") {
        // 没有选项的类型带这个键就拒绝，带什么值都一样。
        Some(options) => Some(parse_drafts(kind, Some(options), false)?),
        None => None,
    };
    let mut link = None;
    for (key, owner) in [("relation", PropertyType::Relation), ("rollup", PropertyType::Rollup), ("formula", PropertyType::Formula)] {
        let Some(value) = body.get(key) else { continue };
        if kind != owner {
            return Err(refused());
        }
        link = Some(match kind {
            PropertyType::Relation => LinkPatch::Relation { two_way: two_way(read_link(value, &["twoWay"])?)? },
            PropertyType::Rollup => LinkPatch::Rollup(parse_rollup(value)?),
            _ => LinkPatch::Formula(parse_formula(value)?),
        });
    }
    if name.is_none() && options.is_none() && link.is_none() {
        return Err(refused());
    }
    Ok(PropertyPatch { name, options, link })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::table_cases::{check, list, load, text};

    fn drafts(drafts: &[OptionDraft]) -> Value {
        let draft = |d: &OptionDraft| {
            let group = d.group.map(StatusGroup::as_str);
            Object::from_iter([
                ("id", Value::from(d.id.clone())),
                ("name", d.name.as_str().into()),
                ("group", group.map(Value::from).into()),
            ])
            .into()
        };
        drafts.iter().map(draft).collect::<Vec<Value>>().into()
    }

    fn json<T: serde::Serialize>(value: &T) -> Value {
        js::parse_json(&js::to_json(value)).unwrap()
    }

    fn create_json(create: PropertyCreate) -> String {
        let (mut options, mut relation, mut rollup, mut formula) = (drafts(&[]), Value::Null, Value::Null, Value::Null);
        let kind = create.spec.kind();
        match create.spec {
            NewProperty::Plain { options: list, .. } => options = drafts(&list),
            NewProperty::Relation { target_database_id, two_way } => {
                relation = Object::from_iter([("targetDatabaseId", Value::from(target_database_id)), ("twoWay", two_way.into())]).into();
            }
            NewProperty::Rollup(config) => rollup = json(&config),
            NewProperty::Formula(config) => formula = json(&config),
        }
        js::to_json(&Object::from_iter([
            ("name", Value::from(create.name)),
            ("type", kind.as_str().into()),
            ("options", options),
            ("relation", relation),
            ("rollup", rollup),
            ("formula", formula),
        ]))
    }

    fn patch_json(patch: PropertyPatch) -> String {
        let (mut relation, mut rollup, mut formula) = (Value::Null, Value::Null, Value::Null);
        match patch.link {
            Some(LinkPatch::Relation { two_way }) => relation = Object::from_iter([("twoWay", two_way)]).into(),
            Some(LinkPatch::Rollup(config)) => rollup = json(&config),
            Some(LinkPatch::Formula(config)) => formula = json(&config),
            None => {}
        }
        js::to_json(&Object::from_iter([
            ("name", Value::from(patch.name)),
            ("options", patch.options.map_or(Value::Null, |list| drafts(&list))),
            ("relation", relation),
            ("rollup", rollup),
            ("formula", formula),
        ]))
    }

    #[test]
    fn requests_and_stored_config_match_the_cases() {
        let cases = load(include_str!("properties_cases.json"));
        let rules: Object = PropertyType::ALL
            .iter()
            .map(|kind| {
                let operators: Vec<Value> = kind
                    .operators()
                    .iter()
                    .map(|(name, value)| vec![Value::from(*name), format!("{value:?}").to_lowercase().into()].into())
                    .collect();
                let rule = Object::from_iter([("writable", Value::from(kind.writable())), ("operators", operators.into())]);
                (kind.as_str(), rule)
            })
            .collect();
        assert_eq!(js::to_json(&rules), text(&cases, "rules"));
        assert_eq!(RollupFn::ALL.iter().map(|f| f.as_str()).collect::<Vec<_>>().join(","), text(&cases, "rollupFns"));

        for case in list(&cases, "create") {
            let input = load(text(case, "input"));
            check(case, parse_property_create(&input).map(create_json));
        }
        for case in list(&cases, "patch") {
            let kind = PropertyType::parse(text(case, "type")).unwrap();
            check(case, parse_property_patch(kind, &load(text(case, "input"))).map(patch_json));
        }
        for case in list(&cases, "read") {
            let kind = PropertyType::parse(text(case, "type")).unwrap();
            let stored = js::parse_json(text(case, "stored")).unwrap_or(Value::Null);
            let config = PropertyConfig::read(kind, &stored);
            assert_eq!(config.stored_json(), text(case, "config"), "{}", text(case, "stored"));
            let property = DatabaseProperty { id: "p0".into(), name: "列".into(), config };
            assert_eq!(js::to_json(&property), text(case, "property"), "{}", text(case, "stored"));
        }
    }
}
