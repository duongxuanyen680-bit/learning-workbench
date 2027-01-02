//! 建表、建行的请求，以及表格和页面的关系。

use crate::domain::ids::{is_row_id, parse_row_id};
use crate::domain::pages::parse_page_title;
use crate::domain::properties::DatabaseProperty;
use crate::domain::values::read_record;
use crate::domain::views::{FilterGroup, ViewFilter, ViewSort, ViewType};
use crate::error::{AppError, Result, invalid};
use crate::js::Value;
use crate::text_enum;
use serde::Serialize;

text_enum!(Placement { Page = "page", Inline = "inline" });

#[derive(Debug, Clone, PartialEq)]
pub struct DatabaseCreate {
    pub page_id: String,
    pub placement: Placement,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseCreated {
    pub id: String,
    pub page_id: String,
    pub placement: Placement,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseDetail {
    #[serde(flatten)]
    pub database: DatabaseCreated,
    pub properties: Vec<DatabaseProperty>,
    pub filters: Vec<ViewFilter>,
    pub sorts: Vec<ViewSort>,
    #[serde(rename = "type")]
    pub view_type: ViewType,
    pub group_property_id: Option<String>,
    pub cover_property_id: Option<String>,
    pub date_property_id: Option<String>,
    pub filter: Option<FilterGroup>,
}

/// 一个页面和表格的关系。
#[derive(Debug, Clone, PartialEq)]
pub enum PageDatabaseLink {
    /// 页面上放着这张表：整页的是 `host`，嵌在正文里的是 `inline`。
    Owner(DatabaseCreated),
    /// 页面是表里的一行。
    Row { database_id: String, host_page_id: String },
}

impl Serialize for PageDatabaseLink {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        #[serde(untagged)]
        enum Wire<'a> {
            Owner {
                role: &'static str,
                #[serde(flatten)]
                database: &'a DatabaseCreated,
            },
            #[serde(rename_all = "camelCase")]
            Row { role: &'static str, database_id: &'a str, host_page_id: &'a str },
        }
        match self {
            Self::Owner(database) => {
                let role = match database.placement {
                    Placement::Page => "host",
                    Placement::Inline => "inline",
                };
                Wire::Owner { role, database }
            }
            Self::Row { database_id, host_page_id } => Wire::Row { role: "row", database_id, host_page_id },
        }
        .serialize(serializer)
    }
}

pub fn parse_database_create(value: &Value) -> Result<DatabaseCreate> {
    let body = read_record(value, "Invalid database")?;
    let placement = body
        .get("placement")
        .and_then(Value::as_str)
        .and_then(Placement::parse)
        .ok_or_else(|| AppError::validation("Invalid placement"))?;
    Ok(DatabaseCreate { page_id: parse_row_id(body.get("pageId"))?.to_owned(), placement })
}

#[derive(Debug, Clone, PartialEq)]
pub struct RowCreate {
    pub title: String,
    pub template_id: Option<String>,
}

pub fn parse_row_create(value: &Value) -> Result<RowCreate> {
    const NO_TITLE: &str = "Title is required";
    let body = read_record(value, NO_TITLE)?;
    let title = body.get("title").ok_or_else(|| AppError::validation(NO_TITLE))?;
    let title = parse_page_title(Some(title))?;
    let template_id = match body.get("templateId").filter(|id| !id.is_null()) {
        Some(id) => Some(parse_row_id(Some(id))?.to_owned()),
        None => None,
    };
    Ok(RowCreate { title, template_id })
}

/// `Idempotency-Key` 请求头。
pub fn parse_idempotency_key(value: Option<&str>) -> Result<Option<&str>> {
    match value {
        Some(key) if !is_row_id(key) => invalid("Invalid idempotency key"),
        _ => Ok(value),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::table_cases::{check, list, load, text};
    use crate::js::{self, Object};

    #[test]
    fn requests_match_the_cases() {
        let cases = load(include_str!("databases_cases.json"));
        for case in list(&cases, "create") {
            let got = parse_database_create(&load(text(case, "input"))).map(|create| {
                let entries = [("pageId", create.page_id.as_str()), ("placement", create.placement.as_str())];
                js::to_json(&Object::from_iter(entries))
            });
            check(case, got);
        }
        for case in list(&cases, "row") {
            let got = parse_row_create(&load(text(case, "input")))
                .map(|row| js::to_json(&Object::from_iter([("title", Value::from(row.title)), ("templateId", row.template_id.into())])));
            check(case, got);
        }
        for case in list(&cases, "key") {
            let input = load(text(case, "input"));
            check(case, parse_idempotency_key(input.as_str()).map(|key| js::to_json(&key)));
        }
    }

    #[test]
    fn page_links_serialize_like_the_api() {
        let owner = |placement| PageDatabaseLink::Owner(DatabaseCreated { id: "d".into(), page_id: "p".into(), placement });
        for (link, json) in [
            (owner(Placement::Page), r#"{"role":"host","id":"d","pageId":"p","placement":"page"}"#),
            (owner(Placement::Inline), r#"{"role":"inline","id":"d","pageId":"p","placement":"inline"}"#),
            (
                PageDatabaseLink::Row { database_id: "d".into(), host_page_id: "h".into() },
                r#"{"role":"row","databaseId":"d","hostPageId":"h"}"#,
            ),
        ] {
            assert_eq!(js::to_json(&link), json);
        }
        let detail = DatabaseDetail {
            database: DatabaseCreated { id: "d".into(), page_id: "p".into(), placement: Placement::Page },
            properties: Vec::new(),
            filters: Vec::new(),
            sorts: Vec::new(),
            view_type: ViewType::Table,
            group_property_id: None,
            cover_property_id: None,
            date_property_id: None,
            filter: None,
        };
        assert_eq!(
            js::to_json(&detail),
            r#"{"id":"d","pageId":"p","placement":"page","properties":[],"filters":[],"sorts":[],"type":"table","groupPropertyId":null,"coverPropertyId":null,"datePropertyId":null,"filter":null}"#
        );
    }
}
