//! 打包好的网页文件。

use super::paths::{is_inside, relative_path_from_url};
use crate::http::{Body, Response};
use std::fs::File;
use std::path::{Path, PathBuf};

pub struct Assets {
    root: PathBuf,
}

fn mime_of(path: &Path) -> &'static str {
    match path.extension().map(|ext| ext.to_string_lossy().to_ascii_lowercase()).as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("txt") => "text/plain; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("wasm") => "application/wasm",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("pdf") => "application/pdf",
        Some("avif") => "image/avif",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        _ => "application/octet-stream",
    }
}

impl Assets {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    /// 符号链接指到目录外时按不存在处理。
    fn open(&self, pathname: &str) -> Option<(PathBuf, File, u64)> {
        let target = self.root.join(relative_path_from_url(pathname)?);
        let real = target.canonicalize().ok()?;
        if !is_inside(&self.root.canonicalize().ok()?, &real) {
            return None;
        }
        let file = File::open(real).ok()?;
        let meta = file.metadata().ok()?;
        meta.is_file().then_some((target, file, meta.len()))
    }

    pub fn serve(&self, method: &str, pathname: &str) -> Response {
        if method != "GET" && method != "HEAD" {
            return Response::new(405, "text/plain;charset=UTF-8", "Method Not Allowed").header("allow", "GET, HEAD");
        }
        let Some((path, file, len)) = self.open(pathname) else {
            return Response::new(404, "text/plain; charset=utf-8", "Not Found");
        };
        let body = if method == "HEAD" { Body::Empty } else { Body::File { file, len } };
        Response { status: 200, headers: vec![("content-type", mime_of(&path).into()), ("content-length", len.to_string().into())], body }
            .header("x-content-type-options", "nosniff")
    }
}
