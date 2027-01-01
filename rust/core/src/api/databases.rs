use crate::dal::User;
use crate::error::Result;
use crate::http::{Request, Response};

pub fn route(_request: &mut Request, _path: &[&str], _user: &User) -> Result<Option<Response>> {
    Ok(None)
}
