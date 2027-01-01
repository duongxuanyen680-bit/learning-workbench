//! `/api/search` 和 `/api/files`：搜索、附件的登记、上传、下载、删除和 PDF 正文。

use std::collections::BTreeSet;
use std::io::{self, Read, Write};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use sha2::Sha256;

use crate::dal::User;
use crate::dal::files::{
    FileSlot, SavedText, expire_pending_file, file_slot, file_text_state, get_file, list_files, mark_file_ready, remove_file, reserve_file,
    save_file_text,
};
use crate::dal::search::{SearchHit, search};
use crate::domain::files::{
    FileMeta, FileStatus, FileTextState, MAX_FILE_TEXT_BYTES, file_object_key, is_text_file_type, match_stored_type, parse_file_create,
    parse_file_text_post, parse_search_query,
};
use crate::error::{AppError, Result, invalid, refusals};
use crate::http::{Body, Request, Response, content_disposition, path_id};

// shortcut: 只给本机用。部署到公网前换成保密的密钥。
const UPLOAD_SECRET: &[u8] = b"workbench-local-upload-secret";

fn upload_signature(user_id: &str, file_id: &str, byte_count: i64, expires_at: i64) -> Result<String> {
    let mut mac = Hmac::<Sha256>::new_from_slice(UPLOAD_SECRET).map_err(|_| AppError::internal("Upload secret"))?;
    mac.update(format!("{user_id}\n{file_id}\n{byte_count}\n{expires_at}").as_bytes());
    Ok(URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
}

/// 链接里的过期时间要和登记的一致，签名按固定时间比较。
fn assert_signature(request: &Request, user: &User, file: &FileMeta, expires_at: i64) -> Result<()> {
    let expires = request.query("exp").filter(|raw| raw.bytes().all(|b| b.is_ascii_digit()));
    let given = request.query("sig").unwrap_or_default();
    let expected = upload_signature(user.id, &file.id, file.byte_count, expires_at)?;
    let differs = expected.bytes().zip(given.bytes()).fold(0, |bits, (a, b)| bits | (a ^ b));
    if expires.and_then(|raw| raw.parse().ok()) != Some(expires_at) || expected.len() != given.len() || differs != 0 {
        return invalid("Upload signature is invalid");
    }
    Ok(())
}

static UPLOADING: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
static UPLOADED: Condvar = Condvar::new();

/// 同一个附件的 PUT 一个接一个处理：检查状态、落盘、失败清理和转为可用之间不能插进另一个，
/// 否则后一个请求会删掉前一个写好的内容。
struct UploadTurn(String);

impl UploadTurn {
    fn wait(id: &str) -> Self {
        let mut busy = UPLOADING.lock();
        while busy.contains(id) {
            UPLOADED.wait(&mut busy);
        }
        busy.insert(id.to_owned());
        Self(id.to_owned())
    }
}

impl Drop for UploadTurn {
    fn drop(&mut self) {
        UPLOADING.lock().remove(&self.0);
        UPLOADED.notify_all();
    }
}

/// 边读边判断整段字节能不能当文字读：合法的 UTF-8，没有 NUL。
#[derive(Default)]
struct TextCheck {
    /// 上一段末尾没读完的字符。
    pending: Vec<u8>,
    bad: bool,
}

impl TextCheck {
    fn push(&mut self, chunk: &[u8]) {
        if self.bad || chunk.contains(&0) {
            self.bad = true;
            return;
        }
        self.pending.extend_from_slice(chunk);
        match std::str::from_utf8(&self.pending) {
            Ok(_) => self.pending.clear(),
            Err(error) if error.error_len().is_none() => {
                self.pending.drain(..error.valid_up_to());
            }
            Err(_) => self.bad = true,
        }
    }

    fn passed(&self) -> bool {
        !self.bad && self.pending.is_empty()
    }
}

/// 把请求体写进对象存储。字节数和声明的不一致时什么都不留，返回 None；否则返回内容能否当文字读。
fn store_upload(body: &mut dyn Read, user: &User, key: &str, declared: i64, text: bool) -> Result<Option<bool>> {
    let mut staged = user.objects.stage(key)?;
    let mut check = TextCheck::default();
    let mut buffer = vec![0; 64 * 1024];
    let mut received = 0;
    loop {
        let read = match body.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => {
                user.objects.delete(key)?;
                return Err(error.into());
            }
        };
        received += read as i64;
        if received > declared {
            break;
        }
        let chunk = buffer.get(..read).unwrap_or_default();
        staged.write_all(chunk)?;
        if text {
            check.push(chunk);
        }
    }
    if received != declared {
        drop(staged);
        user.objects.delete(key)?;
        return Ok(None);
    }
    staged.commit()?;
    Ok(Some(!text || check.passed()))
}

fn size_mismatch() -> AppError {
    AppError::validation("File size does not match the declaration")
}

fn upload_expired() -> AppError {
    AppError::conflict("Upload expired")
}

fn put_content(request: &mut Request, user: &User, id: &str) -> Result<Response> {
    let _turn = UploadTurn::wait(id);
    let (file, expires_at) = match file_slot(user, id)? {
        None => return Ok(Response::not_found()),
        Some(FileSlot::Ready(file)) => {
            // 重复上传不改已有内容，字节数对得上就返回原来的结果。
            let limit = file.byte_count.unsigned_abs();
            if io::copy(&mut request.body().take(limit + 1), &mut io::sink())? != limit {
                return Err(size_mismatch());
            }
            return Ok(Response::json(&file));
        }
        Some(FileSlot::Expired) => {
            expire_pending_file(user, id)?;
            return Err(upload_expired());
        }
        Some(FileSlot::Pending { file, expires_at }) => (file, expires_at),
    };
    assert_signature(request, user, &file, expires_at)?;
    let key = file_object_key(user.id, id);
    let stored = store_upload(request.body(), user, &key, file.byte_count, is_text_file_type(&file.content_type))?;
    let text_ok = stored.ok_or_else(size_mismatch)?;
    let Some((written, _)) = user.objects.open(&key)? else {
        // 别的登记可能刚把过期的对象清掉了，读不回来不能当作类型不符。
        return match file_slot(user, id)? {
            Some(FileSlot::Ready(file)) => Ok(Response::json(&file)),
            Some(FileSlot::Pending { .. }) => Err(AppError::conflict("Upload content missing")),
            Some(FileSlot::Expired) => {
                expire_pending_file(user, id)?;
                Err(upload_expired())
            }
            None => Err(upload_expired()),
        };
    };
    let mut head = Vec::with_capacity(32);
    written.take(32).read_to_end(&mut head)?;
    let Some(content_type) = match_stored_type(&file.content_type, &head, text_ok) else {
        if !matches!(file_slot(user, id)?, Some(FileSlot::Ready(_))) {
            user.objects.delete(&key)?;
        }
        return invalid(refusals::FILE_CONTENTS);
    };
    if let Some(file) = mark_file_ready(user, id, content_type)? {
        return Ok(Response::json(&file));
    }
    match get_file(user, id)? {
        Some(current) if current.status == FileStatus::Ready => Ok(Response::json(&current)),
        current => {
            if current.is_some() {
                expire_pending_file(user, id)?;
            } else {
                // 过期清理先删掉了行，这里写下的对象要自己清掉。
                user.objects.delete(&key)?;
            }
            Err(upload_expired())
        }
    }
}

fn get_content(user: &User, id: &str) -> Result<Response> {
    let Some(file) = get_file(user, id)?.filter(|file| file.status == FileStatus::Ready) else {
        return Ok(Response::not_found());
    };
    let Some((stored, len)) = user.objects.open(&file_object_key(user.id, id))? else {
        return Ok(Response::not_found());
    };
    let disposition = content_disposition(&file.content_type, &file.name);
    Ok(Response { status: 200, headers: vec![("content-type", file.content_type.into())], body: Body::File { file: stored, len } }
        .header("content-disposition", disposition)
        .header("x-content-type-options", "nosniff")
        .header("cache-control", "private, no-store")
        .header("content-length", len.to_string()))
}

fn create_upload(request: &mut Request, user: &User) -> Result<Response> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Upload {
        id: String,
        upload_path: String,
        method: &'static str,
    }
    let body = request.json()?;
    let Some(slot) = reserve_file(user, &parse_file_create(&body)?)? else { return Ok(Response::not_found()) };
    let signature = upload_signature(user.id, &slot.id, slot.byte_count, slot.expires_at)?;
    let upload_path = format!("/api/files/{}/content?exp={}&sig={signature}", slot.id, slot.expires_at);
    Ok(Response::json_with(201, &Upload { id: slot.id, upload_path, method: "PUT" }))
}

#[derive(Serialize)]
struct State {
    state: FileTextState,
}

pub fn route(request: &mut Request, path: &[&str], user: &User) -> Result<Option<Response>> {
    let method = request.method.clone();
    Ok(Some(match (method.as_str(), path) {
        ("GET", ["search"]) => {
            #[derive(Serialize)]
            struct Results {
                results: Vec<SearchHit>,
            }
            let query = parse_search_query(request.query("q").as_deref())?;
            Response::json(&Results { results: search(user, &query)? })
        }
        ("GET", ["files"]) => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Files {
                files: Vec<FileMeta>,
                next_cursor: Option<String>,
            }
            let page = list_files(user, &request.list_query()?)?;
            Response::json(&Files { files: page.items, next_cursor: page.next_cursor })
        }
        ("POST", ["files"]) => create_upload(request, user)?,
        ("GET", ["files", id, "content"]) => get_content(user, &path_id(id)?)?,
        ("PUT", ["files", id, "content"]) => put_content(request, user, &path_id(id)?)?,
        (_, ["search"] | ["files"] | ["files", _, "content"]) => Response::not_found(),
        (method, ["files", id, "text"]) => {
            let id = path_id(id)?;
            match method {
                "GET" => Response::found(file_text_state(user, &id)?.map(|state| State { state })),
                "POST" => {
                    let bytes = request.bytes(MAX_FILE_TEXT_BYTES, "Text is too large")?;
                    let command = parse_file_text_post(request.header("content-type"), &bytes)?;
                    match save_file_text(user, &id, &command)? {
                        SavedText::Saved(state) => Response::json(&State { state }),
                        SavedText::Missing => Response::not_found(),
                        SavedText::NotPdf => return invalid("File is not a PDF"),
                    }
                }
                _ => Response::not_found(),
            }
        }
        (method, ["files", id]) => {
            let id = path_id(id)?;
            match method {
                "GET" => Response::found(get_file(user, &id)?),
                "DELETE" => Response::deleted(&id, remove_file(user, &id)?),
                _ => Response::not_found(),
            }
        }
        _ => return Ok(None),
    }))
}
