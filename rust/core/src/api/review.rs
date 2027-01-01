use crate::dal::User;
use crate::dal::reviews;
use crate::dal::subjects::{self, SubjectDelete};
use crate::domain::review::{parse_answer, parse_library_patch, parse_review_create, parse_review_subject, parse_undo};
use crate::domain::subjects::{SubjectPublic, parse_subject_create, parse_subject_patch};
use crate::error::{Result, invalid};
use crate::http::{Request, Response, path_id};
use crate::js::{Object, Value};
use serde::Serialize;

#[derive(Serialize)]
struct Items<T> {
    items: Vec<T>,
}

/// 只有一个字段的对象。
fn single(key: &str, value: impl Into<Value>) -> Value {
    let mut out = Object::new();
    out.set(key, value);
    out.into()
}

pub fn route(request: &mut Request, path: &[&str], user: &User) -> Result<Option<Response>> {
    let ["review", path @ ..] = path else { return Ok(None) };
    Ok(Some(match (request.method.as_str(), path) {
        ("PATCH" | "PUT" | "DELETE", ["logs", ..]) => Response::error(405, "APPEND_ONLY", "Review log is append-only"),
        (_, ["subjects", rest @ ..]) => return route_subjects(request, rest, user),
        (_, ["items", rest @ ..]) => return route_items(request, rest, user),
        ("POST", ["library"]) => {
            let library = reviews::ensure_library(user)?;
            Response::json_with(if library.created { 201 } else { 200 }, &library)
        }
        ("GET", ["library"]) => Response::found(reviews::library(user)?),
        ("PATCH", ["library"]) => Response::found(reviews::patch_library(user, parse_library_patch(&request.json()?)?)?),
        ("POST", ["session"]) => Response::json_with(201, &single("sessionId", reviews::open_session(user)?)),
        ("GET", ["logs"]) => {
            #[derive(Serialize)]
            struct Logs<T> {
                logs: Vec<T>,
            }
            Response::json(&Logs { logs: reviews::logs(user)? })
        }
        ("GET", ["queue"]) => Response::found(reviews::queue(user)?),
        ("GET", ["due"]) => Response::found(reviews::due(user)?.map(|items| Items { items })),
        ("GET", ["summary"]) => Response::found(reviews::summary(user)?),
        ("POST", ["undo"]) => {
            #[derive(Serialize)]
            struct Undone<T> {
                item: T,
            }
            let (session, log) = parse_undo(&request.json()?)?;
            Response::json(&Undone { item: reviews::undo(user, &session, &log)? })
        }
        _ => return Ok(None),
    }))
}

fn route_subjects(request: &mut Request, path: &[&str], user: &User) -> Result<Option<Response>> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Subjects {
        subjects: Vec<SubjectPublic>,
        uncategorized_count: i64,
    }
    let public = |subject: Option<_>| Response::found(subject.map(SubjectPublic::from));
    Ok(Some(match (request.method.as_str(), path) {
        ("GET", []) => {
            let list = subjects::list(user)?;
            let subjects = list.subjects.into_iter().map(SubjectPublic::from).collect();
            Response::json(&Subjects { subjects, uncategorized_count: list.uncategorized_count })
        }
        ("POST", []) => {
            let created = subjects::create(user, &parse_subject_create(&request.json()?)?)?;
            Response::json_with(201, &SubjectPublic::from(created))
        }
        ("GET", [id]) => public(subjects::subject(user, &path_id(id)?)?),
        ("PATCH", [id]) => {
            let id = path_id(id)?;
            public(subjects::patch(user, &id, parse_subject_patch(&request.json()?)?)?)
        }
        ("DELETE", [id]) => {
            let move_to = request.query("moveTo");
            if move_to.as_deref().is_some_and(|target| target != "none") {
                return invalid("Move target is invalid");
            }
            match subjects::delete(user, &path_id(id)?, move_to.is_some())? {
                None => Response::not_found(),
                Some(SubjectDelete::Done { moved_count }) => Response::json(&single("movedCount", moved_count as f64)),
                Some(SubjectDelete::HasItems { item_count }) => {
                    let mut error = Object::new();
                    error.set("code", "subject_has_items");
                    error.set("message", "Subject still has review items");
                    let mut body = Object::new();
                    body.set("itemCount", item_count as f64);
                    body.set("error", error);
                    Response::json_with(409, &Value::from(body))
                }
            }
        }
        _ => return Ok(None),
    }))
}

fn route_items(request: &mut Request, path: &[&str], user: &User) -> Result<Option<Response>> {
    Ok(Some(match (request.method.as_str(), path) {
        ("POST", []) => Response::created(reviews::create_item(user, parse_review_create(&request.json()?)?)?),
        ("GET", []) => match request.query("subject").as_deref() {
            None => Response::json(&Items { items: reviews::items(user)? }),
            Some("none") => Response::json(&Items { items: reviews::uncategorized_items(user)? }),
            Some(_) => return invalid("Subject filter is invalid"),
        },
        ("POST", [id, "answer"]) => {
            let id = path_id(id)?;
            Response::found(reviews::answer(user, &id, parse_answer(&request.json()?)?)?)
        }
        ("POST", [id, "trash"]) => Response::found(reviews::set_trashed(user, &path_id(id)?, true)?),
        ("POST", [id, "restore"]) => Response::found(reviews::set_trashed(user, &path_id(id)?, false)?),
        ("POST", [id, "rejoin"]) => Response::found(reviews::rejoin_item(user, &path_id(id)?)?),
        ("GET", [id]) => Response::found(reviews::item(user, &path_id(id)?)?),
        ("PATCH", [id]) => {
            let id = path_id(id)?;
            Response::found(reviews::patch_subject(user, &id, parse_review_subject(&request.json()?)?)?)
        }
        ("DELETE", [id]) => {
            if reviews::purge_item(user, &path_id(id)?)? {
                Response::json(&single("deleted", true))
            } else {
                Response::not_found()
            }
        }
        _ => return Ok(None),
    }))
}
