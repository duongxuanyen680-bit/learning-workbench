use crate::dal::User;
use crate::dal::changes::list_changes;
use crate::dal::markdown::{import_markdown, page_markdown};
use crate::dal::backlinks::list_backlinks;
use crate::dal::databases::page_database_link;
use crate::dal::pages;
use crate::dal::paging::CursorPage;
use crate::dal::snapshots::{SnapshotHead, get_snapshot, list_snapshots, restore_snapshot, take_snapshot};
use crate::dal::templates::{self, Template};
use crate::dal::trash::{self, TrashBlock, TrashPage};
use crate::domain::ids::{create_key, parse_row_id};
use crate::domain::markdown::{MAX_MARKDOWN_REQUEST_BYTES, parse_markdown_import};
use crate::domain::pages::{
    LivePage, parse_favorite_place, parse_insert_template, parse_page_create, parse_page_move, parse_page_patch, parse_snapshot_source,
    parse_template_create,
};
use crate::error::{Result, invalid};
use crate::http::{RECORD_NOT_JSON, Request, Response, content_disposition, path_id};
use crate::js;
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Pages {
    pages: Vec<LivePage>,
    next_cursor: Option<String>,
}

fn changes_since(raw: Option<&str>) -> Result<i64> {
    let digits = raw.filter(|raw| *raw == "0" || (!raw.starts_with('0') && !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit())));
    match digits.and_then(|raw| js::safe_integer(raw.parse().ok()?)) {
        Some(since) => Ok(since),
        None => invalid("since must be a non-negative integer"),
    }
}

/// 查页面模板时为 None，查一个表格的行模板时为表格编号。
fn template_filter(request: &Request) -> Result<Option<String>> {
    let given = |name| request.query(name).filter(|value| !value.is_empty());
    match (given("kind").as_deref(), given("databaseId")) {
        (Some("page"), None) => Ok(None),
        (None, Some(id)) => Ok(Some(parse_row_id(Some(&id.into()))?.to_owned())),
        _ => invalid("Invalid template query"),
    }
}

pub fn route(request: &mut Request, path: &[&str], user: &User) -> Result<Option<Response>> {
    Ok(Some(match (request.method.as_str(), path) {
        ("GET", ["changes"]) => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Changes<T> {
                changes: Vec<T>,
                next_cursor: Option<String>,
            }
            let since = changes_since(request.query("since").as_deref())?;
            let page = list_changes(user, since, &request.list_query()?)?;
            Response::json(&Changes { changes: page.items, next_cursor: page.next_cursor })
        }
        ("GET", ["pages"]) => {
            let page = pages::list_page_tree(user, &request.list_query()?)?;
            Response::json(&Pages { pages: page.items, next_cursor: page.next_cursor })
        }
        ("GET", ["favorites"]) => {
            let page = pages::list_favorite_pages(user, &request.list_query()?)?;
            Response::json(&Pages { pages: page.items, next_cursor: page.next_cursor })
        }
        ("POST", ["pages"]) => {
            let input = parse_page_create(&request.json()?)?;
            let key = if input.template_id.is_some() { create_key(request.header("Idempotency-Key"))? } else { None };
            Response::created(pages::create_page(user, &input, key.as_deref())?)
        }
        ("POST", ["pages", "import"]) => {
            let body = request.json_within(MAX_MARKDOWN_REQUEST_BYTES, "Import is too large", RECORD_NOT_JSON)?;
            let input = parse_markdown_import(&body)?;
            let key = create_key(request.header("Idempotency-Key"))?;
            Response::created(import_markdown(user, &input, key.as_deref())?)
        }
        ("POST", ["templates"]) => {
            let input = parse_template_create(&request.json()?)?;
            let key = create_key(request.header("Idempotency-Key"))?;
            Response::created(templates::create_template(user, &input, key.as_deref())?)
        }
        ("GET", ["templates"]) => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Templates {
                templates: Vec<Template>,
                next_cursor: Option<String>,
            }
            let page = templates::list_templates(user, template_filter(request)?.as_deref(), &request.list_query()?)?;
            Response::json(&Templates { templates: page.items, next_cursor: page.next_cursor })
        }
        ("GET", ["trash"]) => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Trash {
                pages: Vec<TrashPage>,
                next_cursor: Option<String>,
                blocks: Vec<TrashBlock>,
            }
            let page = trash::list_trash(user, &request.list_query()?)?;
            Response::json(&Trash { pages: page.items, next_cursor: page.next_cursor, blocks: trash::list_trash_blocks(user)? })
        }
        ("POST", ["trash", "blocks", id, "restore"]) => Response::found(trash::restore_trash_block(user, &path_id(id)?)?),
        ("DELETE", ["trash", "blocks", id]) => {
            let id = path_id(id)?;
            Response::deleted(&id, trash::purge_trash_block(user, &id)?)
        }
        ("POST", ["trash", id, "restore"]) => Response::found(trash::restore_page(user, &path_id(id)?)?),
        ("DELETE", ["trash", id]) => {
            let id = path_id(id)?;
            Response::deleted(&id, trash::purge_page(user, &id)?)
        }
        (_, ["pages", id, rest @ ..]) => return route_page(request, id, rest, user),
        _ => return Ok(None),
    }))
}

fn route_page(request: &mut Request, id: &str, rest: &[&str], user: &User) -> Result<Option<Response>> {
    let method = request.method.clone();
    Ok(Some(match (method.as_str(), rest) {
        ("GET", ["database"]) => Response::found(page_database_link(user, &path_id(id)?)?),
        ("GET", ["backlinks"]) => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Backlinks<T> {
                backlinks: Vec<T>,
                next_cursor: Option<String>,
            }
            let page = list_backlinks(user, &path_id(id)?, &request.list_query()?)?;
            Response::found(page.map(|page| Backlinks { backlinks: page.items, next_cursor: page.next_cursor }))
        }
        ("GET", ["markdown"]) => match page_markdown(user, &path_id(id)?)? {
            Some(page) => Response::new(200, "text/markdown; charset=utf-8", page.markdown)
                .header("content-disposition", content_disposition("text/markdown", &page.filename)),
            None => Response::not_found(),
        },
        ("POST", ["duplicate"]) => Response::created(pages::duplicate_page(user, &path_id(id)?)?),
        ("POST", ["move"]) => {
            let id = path_id(id)?;
            Response::found(pages::move_page(user, &id, &parse_page_move(&request.json()?)?)?)
        }
        // 收藏和页面本身先检查编号，再看方法认不认识。
        (method, ["favorite"]) => {
            let id = path_id(id)?;
            match method {
                "POST" => {
                    let before = parse_favorite_place(&request.json_or_empty()?)?;
                    Response::found(pages::favorite_page(user, &id, before.as_deref())?)
                }
                "DELETE" => Response::found(pages::set_favorite(user, &id, None)?),
                _ => return Ok(None),
            }
        }
        ("POST", ["snapshots", snapshot, "restore"]) => {
            #[derive(Serialize)]
            struct Restored {
                restored: bool,
            }
            let restored = restore_snapshot(user, &path_id(id)?, &path_id(snapshot)?)?;
            Response::found(restored.then_some(Restored { restored }))
        }
        ("GET", ["snapshots", snapshot]) => {
            Response::found(get_snapshot(user, &path_id(id)?, &path_id(snapshot)?, &request.list_query()?)?)
        }
        (method, ["snapshots"]) => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Snapshots {
                snapshots: Vec<SnapshotHead>,
                next_cursor: Option<String>,
            }
            let id = path_id(id)?;
            match method {
                "GET" => {
                    let page = list_snapshots(user, &id, &request.list_query()?)?;
                    Response::found(page.map(|CursorPage { items, next_cursor }| Snapshots { snapshots: items, next_cursor }))
                }
                "POST" => Response::found(take_snapshot(user, &id, parse_snapshot_source(&request.json()?)?, None)?),
                _ => return Ok(None),
            }
        }
        ("POST", ["template"]) => {
            let id = path_id(id)?;
            let key = create_key(request.header("Idempotency-Key"))?;
            Response::created(templates::save_page_as_template(user, &id, key.as_deref())?)
        }
        ("POST", ["insert-template"]) => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Inserted {
                block_ids: Vec<String>,
            }
            let Some(key) = create_key(request.header("Idempotency-Key"))? else { return invalid("Idempotency key is required") };
            let input = parse_insert_template(&request.json()?)?;
            let inserted = templates::insert_template(user, &path_id(id)?, &input, &key)?;
            Response::created(inserted.map(|block_ids| Inserted { block_ids }))
        }
        (method, []) => {
            let id = path_id(id)?;
            match method {
                "GET" => Response::found(pages::get_page(user, &id)?),
                "PATCH" => Response::found(pages::update_page(user, &id, &parse_page_patch(&request.json()?)?)?),
                "DELETE" => Response::deleted(&id, trash::move_page_to_trash(user, &id)?),
                _ => return Ok(None),
            }
        }
        _ => return Ok(None),
    }))
}
