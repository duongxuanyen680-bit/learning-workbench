//! `/api/pages/:id/blocks`：读一页的内容块，保存一批改动。

use serde::Serialize;

use crate::dal::User;
use crate::dal::blocks::{apply_block_diff, list_page_blocks};
use crate::domain::blocks::{PageBlock, parse_block_diff};
use crate::error::{Result, refusals};
use crate::http::{Request, Response, path_id};

const MAX_DIFF_BYTES: usize = 2_000_000;
/// 本机整页原子保存的请求上限。
const MAX_ATOMIC_DIFF_BYTES: usize = 40_000_000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Listed {
    blocks: Vec<PageBlock>,
    next_cursor: Option<String>,
}

#[derive(Serialize)]
struct Written {
    blocks: Vec<PageBlock>,
}

pub fn route(request: &mut Request, path: &[&str], user: &User) -> Result<Option<Response>> {
    let ["pages", id, "blocks"] = path else { return Ok(None) };
    let id = path_id(id)?;
    Ok(Some(match request.method.as_str() {
        "GET" => {
            let page = list_page_blocks(user, &id, &request.list_query()?)?;
            Response::found(page.map(|page| Listed { blocks: page.items, next_cursor: page.next_cursor }))
        }
        "PUT" => {
            let atomic = request.header("x-workbench-atomic") == Some("1");
            let limit = if atomic { MAX_ATOMIC_DIFF_BYTES } else { MAX_DIFF_BYTES };
            let body = request.json_within(limit, refusals::BLOCK_DIFF_TOO_LARGE, "Block diff must be JSON")?;
            match apply_block_diff(user, &id, parse_block_diff(&body, atomic)?) {
                Err(error) if error.is_constraint() => Response::error(409, "CONFLICT", "Block version conflict"),
                written => Response::found(written?.map(|blocks| Written { blocks })),
            }
        }
        _ => return Ok(None),
    }))
}
