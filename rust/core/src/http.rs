//! 请求和响应。桌面外壳和测试服务器都把自己的请求换成这里的类型再交给 `api::handle`。

use crate::error::{AppError, Result, invalid};
use crate::{domain::ids::row_id, js};
use serde::Serialize;
use std::borrow::Cow;
use std::io::Read;

pub const MAX_RECORD_JSON_BYTES: usize = 32_768;
const RECORD_TOO_LARGE: &str = "Record JSON is too large";
pub const RECORD_NOT_JSON: &str = "Record body must be JSON";

pub struct Request<'a> {
    /// 大写。
    pub method: String,
    pub url: url::Url,
    headers: Vec<(String, String)>,
    body: Box<dyn Read + 'a>,
}

impl<'a> Request<'a> {
    /// `target` 是路径加查询串，例如 `/api/pages?cursor=x`。
    pub fn new(method: &str, target: &str, headers: Vec<(String, String)>, body: Box<dyn Read + 'a>) -> Result<Self> {
        let url = url::Url::parse("http://127.0.0.1").and_then(|base| base.join(target)).map_err(|_| AppError::internal("Invalid URL"))?;
        Ok(Self { method: method.to_ascii_uppercase(), url, headers, body })
    }

    pub fn path(&self) -> &str {
        self.url.path()
    }

    /// 头部名称不区分大小写。
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }

    /// `url.searchParams.get(name)`
    pub fn query(&self, name: &str) -> Option<String> {
        self.url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned())
    }

    pub fn body(&mut self) -> &mut (dyn Read + 'a) {
        &mut *self.body
    }

    /// 读完请求体，超过 `limit` 字节时以 `too_large` 拒绝。
    pub fn bytes(&mut self, limit: usize, too_large: &'static str) -> Result<Vec<u8>> {
        let declared = self.header("content-length").filter(|raw| !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()));
        if declared.is_some_and(|raw| raw.parse::<f64>().is_ok_and(|size| size > limit as f64)) {
            return invalid(too_large);
        }
        let mut bytes = Vec::new();
        self.body.by_ref().take(limit as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > limit { invalid(too_large) } else { Ok(bytes) }
    }

    pub fn text(&mut self, limit: usize, too_large: &'static str) -> Result<String> {
        Ok(js::decode_utf8(&self.bytes(limit, too_large)?))
    }

    pub fn json(&mut self) -> Result<js::Value> {
        self.json_within(MAX_RECORD_JSON_BYTES, RECORD_TOO_LARGE, RECORD_NOT_JSON)
    }

    pub fn json_within(&mut self, limit: usize, too_large: &'static str, not_json: &'static str) -> Result<js::Value> {
        js::parse_json(&self.text(limit, too_large)?).ok_or_else(|| AppError::validation(not_json))
    }

    /// 空请求体当作空对象。
    pub fn json_or_empty(&mut self) -> Result<js::Value> {
        let text = self.text(MAX_RECORD_JSON_BYTES, RECORD_TOO_LARGE)?;
        if text.is_empty() {
            return Ok(js::Object::new().into());
        }
        js::parse_json(&text).ok_or_else(|| AppError::validation(RECORD_NOT_JSON))
    }

    /// 分页参数。
    pub fn list_query(&self) -> Result<ListQuery> {
        let page_size = match self.query("pageSize") {
            None => None,
            Some(raw) if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) => Some(raw.parse().unwrap_or(u32::MAX)),
            Some(_) => return invalid(BAD_PAGE_SIZE),
        };
        Ok(ListQuery { cursor: self.query("cursor"), page_size })
    }
}

/// 路径里的编号，先解码再检查格式。
pub fn path_id(raw: &str) -> Result<String> {
    js::decode_uri_component(raw).and_then(|id| row_id(&id).ok().map(str::to_owned)).ok_or_else(|| AppError::validation("Invalid id"))
}

/// 下载用的 `Content-Disposition`。文件名里的换行和引号去掉。
pub fn content_disposition(content_type: &str, name: &str) -> String {
    let kept: String = name.chars().filter(|c| !matches!(c, '\r' | '\n' | '"')).collect();
    // RFC 5987 不允许这几个字符原样出现。
    let encoded = js::encode_uri_component(&kept).replace('\'', "%27").replace('(', "%28").replace(')', "%29").replace('*', "%2A");
    format!("{}; filename*=UTF-8''{encoded}", crate::domain::files::file_disposition(content_type))
}

pub const MAX_PAGE_SIZE: u32 = 50;
pub const BAD_PAGE_SIZE: &str = "pageSize must be an integer from 1 to 50";

#[derive(Debug, Clone, Default)]
pub struct ListQuery {
    pub cursor: Option<String>,
    pub page_size: Option<u32>,
}

#[derive(Debug)]
pub enum Body {
    Empty,
    Bytes(Vec<u8>),
    /// 附件和静态文件不读进内存，由调用方边读边发。
    File {
        file: std::fs::File,
        len: u64,
    },
}

#[derive(Debug)]
pub struct Response {
    pub status: u16,
    pub headers: Vec<(&'static str, Cow<'static, str>)>,
    pub body: Body,
}

impl Response {
    pub fn new(status: u16, content_type: &'static str, body: impl Into<Vec<u8>>) -> Self {
        Self { status, headers: vec![("content-type", content_type.into())], body: Body::Bytes(body.into()) }
    }

    /// 200 JSON
    pub fn json<T: Serialize + ?Sized>(value: &T) -> Self {
        Self::json_with(200, value)
    }

    pub fn json_with<T: Serialize + ?Sized>(status: u16, value: &T) -> Self {
        Self::new(status, "application/json", js::to_json(value))
    }

    /// 有值时 200，没有时 404。
    pub fn found<T: Serialize>(value: Option<T>) -> Self {
        value.map_or_else(Self::not_found, |value| Self::json(&value))
    }

    /// 有值时 201，没有时 404。
    pub fn created<T: Serialize>(value: Option<T>) -> Self {
        value.map_or_else(Self::not_found, |value| Self::json_with(201, &value))
    }

    /// 删除结果：`{"id":...,"deleted":true}` 或 404。
    pub fn deleted(id: &str, removed: bool) -> Self {
        #[derive(Serialize)]
        struct Deleted<'a> {
            id: &'a str,
            deleted: bool,
        }
        if removed { Self::json(&Deleted { id, deleted: true }) } else { Self::not_found() }
    }

    pub fn not_found() -> Self {
        Self::error(404, "NOT_FOUND", "Not found")
    }

    pub fn error(status: u16, code: &str, message: &str) -> Self {
        #[derive(Serialize)]
        struct Detail<'a> {
            code: &'a str,
            message: &'a str,
        }
        #[derive(Serialize)]
        struct ErrorBody<'a> {
            error: Detail<'a>,
        }
        Self::json_with(status, &ErrorBody { error: Detail { code, message } })
    }

    pub fn header(mut self, name: &'static str, value: impl Into<Cow<'static, str>>) -> Self {
        self.headers.push((name, value.into()));
        self
    }

    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

impl From<AppError> for Response {
    fn from(error: AppError) -> Self {
        match error {
            AppError::ModuleDisabled => Self::error(403, "MODULE_DISABLED", "Module is disabled"),
            AppError::Validation { code, message } => Self::error(400, code, &message),
            AppError::Conflict(message) => Self::error(409, "CONFLICT", &message),
            other => {
                eprintln!("{other}");
                Self::error(500, "INTERNAL", "Internal error")
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disposition_encodes_the_file_name() {
        assert_eq!(
            content_disposition("application/zip", "a b\"c\r\n'()*-_.!~中😀&=;.pdf"),
            "attachment; filename*=UTF-8''a%20bc%27%28%29%2A-_.!~%E4%B8%AD%F0%9F%98%80%26%3D%3B.pdf"
        );
        assert_eq!(content_disposition("image/png", "x.png"), "inline; filename*=UTF-8''x.png");
    }
}
