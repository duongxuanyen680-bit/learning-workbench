//! 身份、主题色和目标日期。

use crate::dal::User;
use crate::dal::preferences::{self, GoalRecord, is_accent};
use crate::domain::subjects::parse_goal;
use crate::error::{Result, invalid};
use crate::http::{Request, Response};
use crate::js::Value;
use serde::Serialize;

const BAD_ACCENT: &str = "Accent must be #rrggbb";

pub fn route(request: &mut Request, path: &[&str], user: &User) -> Result<Option<Response>> {
    #[derive(Serialize)]
    struct Goal {
        goal: Option<GoalRecord>,
    }
    #[derive(Serialize)]
    struct Me<'a> {
        id: &'a str,
    }
    Ok(Some(match (request.method.as_str(), path) {
        ("GET", ["me"]) => Response::json(&Me { id: user.id }),
        ("GET", ["settings", "goal"]) => Response::json(&Goal { goal: preferences::goal(user)? }),
        ("PUT", ["settings", "goal"]) => {
            let goal = parse_goal(&request.json()?)?;
            Response::json(&Goal { goal: preferences::put_goal(user, goal)? })
        }
        ("GET", ["preferences"]) => Response::json(&preferences::preference(user)?),
        ("PUT", ["preferences"]) => {
            let body = request.json()?;
            match body.get("accent").and_then(Value::as_str) {
                Some(accent) if is_accent(accent) => Response::json(&preferences::set_accent(user, Some(accent.to_owned()))?),
                _ => return invalid(BAD_ACCENT),
            }
        }
        ("DELETE", ["preferences"]) => Response::json(&preferences::set_accent(user, None)?),
        _ => return Ok(None),
    }))
}
