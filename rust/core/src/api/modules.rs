use crate::dal::User;
use crate::dal::modules::{self, ModuleStatus, StoredRecord};
use crate::error::{AppError, Result};
use crate::http::{Request, Response, path_id};
use serde::Serialize;

struct Manifest {
    id: &'static str,
    version: i64,
    title: &'static str,
}

const REGISTRY: [Manifest; 1] = [Manifest { id: "sample.ping", version: 1, title: "样例" }];

#[derive(Serialize)]
struct ModuleView {
    id: &'static str,
    title: &'static str,
    version: i64,
    status: ModuleStatus,
}

#[derive(Serialize)]
struct Modules {
    modules: Vec<ModuleView>,
}

#[derive(Serialize)]
struct Switched {
    id: &'static str,
    status: ModuleStatus,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Records {
    records: Vec<StoredRecord>,
    next_cursor: Option<String>,
}

pub fn route(request: &mut Request, path: &[&str], user: &User) -> Result<Option<Response>> {
    let (id, rest) = match path {
        ["modules"] if request.method == "GET" => return list(user).map(Some),
        ["modules", id, rest @ ..] => (*id, rest),
        _ => return Ok(None),
    };
    let Some(module) = REGISTRY.iter().find(|module| module.id == id) else { return Ok(None) };
    let switched = |status| Response::json(&Switched { id: module.id, status });
    Ok(Some(match (request.method.as_str(), rest) {
        ("POST", ["enable"]) => switched(modules::enable(user, module.id, module.version)?),
        ("POST", ["disable"]) => switched(modules::disable(user, module.id)?),
        ("GET", ["records"]) => {
            let page = modules::records(user, module.id, &request.list_query()?)?;
            Response::json(&Records { records: page.items, next_cursor: page.next_cursor })
        }
        ("GET", ["records", record]) => Response::found(modules::record(user, module.id, &path_id(record)?)?),
        ("PUT", ["records", record]) => {
            let record = path_id(record)?;
            if modules::status(user, module.id)? != ModuleStatus::Enabled {
                return Err(AppError::ModuleDisabled);
            }
            Response::json(&modules::put_record(user, module.id, &record, &request.json()?)?)
        }
        ("DELETE", ["records", record]) => {
            let record = path_id(record)?;
            Response::deleted(&record, modules::remove_record(user, module.id, &record)?)
        }
        _ => return Ok(None),
    }))
}

fn list(user: &User) -> Result<Response> {
    let views = REGISTRY.iter().map(|module| {
        Ok(ModuleView { id: module.id, title: module.title, version: module.version, status: modules::status(user, module.id)? })
    });
    Ok(Response::json(&Modules { modules: views.collect::<Result<_>>()? }))
}
