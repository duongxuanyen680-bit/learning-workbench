//! `/api/desktop/` 下的展台清单和工作区接口，只供应用自己的页面调用。

use super::protocol::{BlockedSummary, BlockedTracker};
use super::registry::{AuthorizationPatch, EntryKind, EntryUpdate, HtmlEntryView, HtmlRegistry, NOT_FOUND, NewEntry, Refusal};
use serde::Serialize;
use workbench_core::error::Result;
use workbench_core::http::{Request, Response};
use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::mirror::MirrorStatus;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStatus {
    pub data_dir: String,
    pub configured: bool,
    pub workspace_id: String,
    pub directory_ownership: String,
    pub mirror: Option<MirrorStatus>,
}

/// 当前工作区里接口要用到的动作。
pub trait WorkspaceControl {
    /// 没有打开的工作区时为 None。
    fn status(&self) -> Option<WorkspaceStatus>;
    fn rebuild_mirror(&self) -> Result<Option<MirrorStatus>>;
    fn switch_mirror_dir(&self, mirror_dir_name: &str) -> Result<Option<MirrorStatus>>;
}

#[derive(Serialize)]
struct StandEntry {
    #[serde(flatten)]
    view: HtmlEntryView,
    blocked: BlockedSummary,
}

#[derive(Serialize)]
struct EntryBody {
    entry: StandEntry,
}

#[derive(Serialize)]
struct Mirror {
    mirror: Option<MirrorStatus>,
}

fn invalid(message: &str) -> Response {
    Response::error(400, "INVALID_INPUT", message)
}

fn method_not_allowed() -> Response {
    Response::error(405, "METHOD_NOT_ALLOWED", "Method not allowed")
}

fn no_route() -> Response {
    Response::error(404, "NOT_FOUND", "Not Found")
}

fn refused(refusal: Refusal) -> Response {
    Response::error(refusal.status, refusal.code, refusal.message)
}

/// 请求体是 JSON 对象时返回它。
fn object_body(request: &mut Request<'_>) -> Option<Object> {
    let mut bytes = Vec::new();
    request.body().read_to_end(&mut bytes).ok()?;
    match js::parse_json(&js::decode_utf8(&bytes))? {
        Value::Object(object) => Some(object),
        _ => None,
    }
}

/// 可以不给的字段；给了但类型不对时返回 `message`。
fn optional<'a, T>(
    body: &'a Object,
    name: &str,
    read: impl FnOnce(&'a Value) -> Option<T>,
    message: &'static str,
) -> std::result::Result<Option<T>, &'static str> {
    body.get(name).map(|value| read(value).ok_or(message)).transpose()
}

fn non_blank(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !js::trim(text).is_empty())
}

const BAD_GROUP: &str = "分组必须是文本";
const BAD_FAVORITE: &str = "收藏标记必须是布尔值";

fn new_entry(body: Option<&Object>) -> std::result::Result<NewEntry<'_>, &'static str> {
    let no_path = "请提供有效的文件或目录路径";
    let body = body.ok_or(no_path)?;
    Ok(NewEntry {
        path: body.get("path").and_then(non_blank).ok_or(no_path)?,
        kind: optional(body, "kind", EntryKind::parse, "无效的条目类型")?,
        title: optional(body, "title", Value::as_str, "标题必须是文本")?,
        group: optional(body, "group", Value::as_str, BAD_GROUP)?,
        favorite: optional(body, "favorite", Value::as_bool, BAD_FAVORITE)?.unwrap_or(false),
    })
}

fn entry_update(body: Option<&Object>) -> std::result::Result<EntryUpdate<'_>, &'static str> {
    let body = body.ok_or("请求体必须是 JSON 对象")?;
    Ok(EntryUpdate {
        title: optional(body, "title", non_blank, "标题不能为空")?,
        group: optional(body, "group", Value::as_str, BAD_GROUP)?,
        favorite: optional(body, "favorite", Value::as_bool, BAD_FAVORITE)?,
    })
}

struct Api<'a> {
    registry: &'a HtmlRegistry,
    blocked: &'a BlockedTracker,
}

impl Api<'_> {
    fn stand(&self, view: HtmlEntryView) -> StandEntry {
        StandEntry { blocked: self.blocked.summary(&view.entry.id), view }
    }

    fn list(&self) -> Response {
        #[derive(Serialize)]
        struct List {
            entries: Vec<StandEntry>,
            error: Option<&'static str>,
        }
        let (entries, error) = self.registry.list();
        Response::json(&List { entries: entries.into_iter().map(|view| self.stand(view)).collect(), error })
    }

    fn add(&self, request: &mut Request<'_>) -> Result<Response> {
        let body = object_body(request);
        let input = match new_entry(body.as_ref()) {
            Ok(input) => input,
            Err(message) => return Ok(invalid(message)),
        };
        Ok(match self.registry.add(&input)? {
            Some(view) => Response::json_with(201, &EntryBody { entry: self.stand(view) }),
            None => Response::error(400, "INVALID_PATH", "所选路径不是可用的 HTML 文件或目录"),
        })
    }

    /// `/entries/<id>/…` 下的动作。
    fn action(&self, request: &mut Request<'_>, id: &str, action: &str) -> Result<Response> {
        let method = match action {
            "blocked" => "GET",
            "authorization" => "PATCH",
            _ => "POST",
        };
        if request.method != method {
            return Ok(method_not_allowed());
        }
        if self.registry.get(id).is_none() {
            return Ok(refused(NOT_FOUND));
        }
        #[derive(Serialize)]
        struct Cleared {
            blocked: BlockedSummary,
        }
        let result = match action {
            "blocked" => return Ok(Response::json(&self.blocked.summary(id))),
            "blocked/clear" => {
                self.blocked.clear(id);
                return Ok(Response::json(&Cleared { blocked: self.blocked.summary(id) }));
            }
            "authorization" => {
                let body = object_body(request).map(Value::Object);
                let Some(patch) = body.as_ref().and_then(AuthorizationPatch::parse) else { return Ok(invalid("无效的授权设置")) };
                self.registry.update_authorization(id, patch)?
            }
            _ => {
                let body = object_body(request);
                let path = body.as_ref().and_then(|body| body.get("path")).and_then(non_blank);
                let trust = body.as_ref().and_then(|body| body.get("trustConfirmed")).and_then(Value::as_bool);
                let (Some(path), Some(trust)) = (path, trust) else { return Ok(invalid("请提供新路径和信任确认标记")) };
                self.registry.relocate(id, path, trust)?
            }
        };
        Ok(match result {
            Ok(view) => {
                self.blocked.clear(id);
                Response::json(&EntryBody { entry: self.stand(view) })
            }
            Err(refusal) => refused(refusal),
        })
    }

    fn entry(&self, request: &mut Request<'_>, id: &str) -> Result<Response> {
        match request.method.as_str() {
            "PATCH" => {
                let body = object_body(request);
                let update = match entry_update(body.as_ref()) {
                    Ok(update) => update,
                    Err(message) => return Ok(invalid(message)),
                };
                Ok(match self.registry.update(id, &update)? {
                    Some(view) => Response::json(&EntryBody { entry: self.stand(view) }),
                    None => refused(NOT_FOUND),
                })
            }
            "DELETE" => {
                if !self.registry.remove(id)? {
                    return Ok(refused(NOT_FOUND));
                }
                self.blocked.clear(id);
                #[derive(Serialize)]
                struct Removed {
                    ok: bool,
                }
                Ok(Response::json(&Removed { ok: true }))
            }
            _ => Ok(method_not_allowed()),
        }
    }
}

fn mirror(request: &mut Request<'_>, workspace: &dyn WorkspaceControl, rebuild: bool) -> Response {
    if request.method != "POST" {
        return method_not_allowed();
    }
    if rebuild {
        return match workspace.rebuild_mirror() {
            Ok(mirror) => Response::json(&Mirror { mirror }),
            Err(_) => Response::error(500, "MIRROR_REBUILD_FAILED", "无法重建镜像，请检查目录和写入权限"),
        };
    }
    let body = object_body(request);
    let Some(name) = body.as_ref().and_then(|body| body.get("mirrorDirName")).and_then(non_blank) else {
        return invalid("请提供有效的镜像目录名");
    };
    match workspace.switch_mirror_dir(name) {
        Ok(mirror) => Response::json(&Mirror { mirror }),
        Err(_) => invalid("无法切换镜像目录，请检查目录名和工作区元数据"),
    }
}

/// 回答一个 `/api/desktop/` 请求。返回错误表示清单没能写盘。
pub fn handle(
    request: &mut Request<'_>,
    registry: &HtmlRegistry,
    blocked: &BlockedTracker,
    workspace: &dyn WorkspaceControl,
) -> Result<Response> {
    let api = Api { registry, blocked };
    let path = request.path().to_owned();
    match path.as_str() {
        "/api/desktop/workspace/status" => Ok(if request.method != "GET" {
            method_not_allowed()
        } else {
            workspace
                .status()
                .map_or_else(|| Response::error(503, "WORKSPACE_UNAVAILABLE", "当前工作区不可用"), |status| Response::json(&status))
        }),
        "/api/desktop/workspace/mirror/rebuild" => Ok(mirror(request, workspace, true)),
        "/api/desktop/workspace/mirror/alternate" => Ok(mirror(request, workspace, false)),
        "/api/desktop/html-registry" => Ok(if request.method == "GET" { api.list() } else { method_not_allowed() }),
        "/api/desktop/html-registry/entries" => {
            if request.method == "POST" {
                api.add(request)
            } else {
                Ok(method_not_allowed())
            }
        }
        _ => {
            let Some(rest) = path.strip_prefix("/api/desktop/html-registry/entries/") else { return Ok(no_route()) };
            let (raw, action) = rest.split_once('/').map_or((rest, None), |(raw, action)| (raw, Some(action)));
            if raw.is_empty() || !matches!(action, None | Some("blocked" | "blocked/clear" | "authorization" | "relocate")) {
                return Ok(no_route());
            }
            let Some(id) = js::decode_uri_component(raw) else {
                return Ok(Response::error(400, "INVALID_ID", "无效的条目标识"));
            };
            match action {
                Some(action) => api.action(request, &id, action),
                None => api.entry(request, &id),
            }
        }
    }
}
