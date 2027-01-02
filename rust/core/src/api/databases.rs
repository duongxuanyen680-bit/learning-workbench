//! `/api/databases`。

use crate::dal::database_csv::{database_csv, import_csv};
use crate::dal::database_properties::{create_property, delete_property, update_property};
use crate::dal::database_rows::{create_row, query_rows, set_cell, trash_row};
use crate::dal::databases::{create_database, get_database, list_visible_databases, replace_database_view};
use crate::dal::{User, paging::CursorPage};
use crate::domain::cells::parse_cell_request;
use crate::domain::csv::MAX_IMPORT_TEXT_BYTES;
use crate::domain::databases::{parse_database_create, parse_idempotency_key, parse_row_create};
use crate::domain::properties::{parse_property_create, parse_property_patch};
use crate::error::{AppError, Result, invalid};
use crate::http::{Request, Response, path_id};
use crate::js;
use serde::Serialize;

pub fn route(request: &mut Request, path: &[&str], user: &User) -> Result<Option<Response>> {
    let ["databases", path @ ..] = path else { return Ok(None) };
    Ok(Some(match (request.method.as_str(), path) {
        ("POST", []) => Response::created(create_database(user, parse_database_create(&request.json()?)?)?),
        ("GET", []) => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Databases<T> {
                databases: Vec<T>,
                next_cursor: Option<String>,
            }
            let CursorPage { items, next_cursor } = list_visible_databases(user, &request.list_query()?)?;
            Response::json(&Databases { databases: items, next_cursor })
        }
        ("GET", [id]) => Response::found(get_database(user, &path_id(id)?)?),
        ("PUT", [id, "view"]) => {
            let id = path_id(id)?;
            Response::found(replace_database_view(user, &id, &request.json()?)?)
        }
        ("POST", [id, "properties"]) => {
            let id = path_id(id)?;
            Response::created(create_property(user, &id, &parse_property_create(&request.json()?)?)?)
        }
        ("PATCH", [id, "properties", property]) => {
            let (id, property) = (path_id(id)?, path_id(property)?);
            let database = get_database(user, &id)?;
            let stored = database.as_ref().and_then(|database| database.properties.iter().find(|item| item.id == property));
            let Some(stored) = stored else { return Ok(Some(Response::not_found())) };
            Response::found(update_property(user, &id, &property, &parse_property_patch(stored.kind(), &request.json()?)?)?)
        }
        ("DELETE", [id, "properties", property]) => {
            let (id, property) = (path_id(id)?, path_id(property)?);
            Response::deleted(&property, delete_property(user, &id, &property)?)
        }
        ("PUT", [id, "rows", row, "cells"]) => {
            let (id, row) = (path_id(id)?, path_id(row)?);
            Response::found(set_cell(user, &id, &row, &parse_cell_request(&request.json()?)?)?)
        }
        ("DELETE", [id, "rows", row]) => {
            let (id, row) = (path_id(id)?, path_id(row)?);
            Response::deleted(&row, trash_row(user, &id, &row)?)
        }
        ("GET", [id, "rows"]) => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Rows<T> {
                rows: Vec<T>,
                next_cursor: Option<String>,
            }
            let unfiltered = request.query("unfiltered").as_deref() == Some("1");
            let page = query_rows(user, &path_id(id)?, &request.list_query()?, unfiltered)?;
            Response::found(page.map(|CursorPage { items, next_cursor }| Rows { rows: items, next_cursor }))
        }
        ("POST", [id, "rows"]) => {
            let id = path_id(id)?;
            let input = parse_row_create(&request.json()?)?;
            Response::created(create_row(user, &id, &input, parse_idempotency_key(request.header("Idempotency-Key"))?)?)
        }
        ("GET", [id, "csv"]) => match database_csv(user, &path_id(id)?)? {
            Some(stored) => Response::new(200, "text/csv; charset=utf-8", stored.csv)
                .header("x-workbench-export-note", js::encode_uri_component(&stored.note)),
            None => Response::not_found(),
        },
        ("POST", [id, "csv"]) => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Imported {
                row_ids: Vec<String>,
            }
            let id = path_id(id)?;
            if !request.header("content-type").unwrap_or_default().to_lowercase().starts_with("text/csv") {
                return invalid("Content-Type must be text/csv");
            }
            let key = parse_idempotency_key(request.header("Idempotency-Key"))?
                .ok_or_else(|| AppError::validation("Idempotency key is required"))?
                .to_owned();
            let text = request.text(MAX_IMPORT_TEXT_BYTES, "Import is too large")?;
            Response::created(import_csv(user, &id, &text, &key)?.map(|row_ids| Imported { row_ids }))
        }
        _ => return Ok(None),
    }))
}
