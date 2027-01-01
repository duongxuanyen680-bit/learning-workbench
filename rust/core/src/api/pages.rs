use crate::dal::User;
use crate::dal::changes::list_changes;
use crate::dal::pages;
use crate::domain::ids::create_key;
use crate::domain::pages::{LivePage, parse_favorite_place, parse_page_create, parse_page_move, parse_page_patch};
use crate::error::{Result, invalid};
use crate::http::{Request, Response, path_id};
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
        (_, ["pages", id, rest @ ..]) => return route_page(request, id, rest, user),
        _ => return Ok(None),
    }))
}

fn route_page(request: &mut Request, id: &str, rest: &[&str], user: &User) -> Result<Option<Response>> {
    let method = request.method.clone();
    Ok(Some(match (method.as_str(), rest) {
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
        (method, []) => {
            let id = path_id(id)?;
            match method {
                "GET" => Response::found(pages::get_page(user, &id)?),
                "PATCH" => Response::found(pages::update_page(user, &id, &parse_page_patch(&request.json()?)?)?),
                _ => return Ok(None),
            }
        }
        _ => return Ok(None),
    }))
}
