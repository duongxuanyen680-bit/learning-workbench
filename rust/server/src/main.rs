//! 用 HTTP 提供后端，供接口测试和性能测量使用。
//!
//! `workbench-server <数据目录> <网页目录> <迁移目录> [--testing] [--port N]`
//! 启动后在标准输出写一行地址，标准输入关闭时退出。

mod testing;

use std::io::Read;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use workbench_core::dal::{User, db::Db};
use workbench_core::domain::ids::DEFAULT_USER_ID;
use workbench_core::http::{Body, Request, Response};
use workbench_core::runtime::{assets::Assets, data_files, migrate, object_store::ObjectStore};
use workbench_core::{AppError, Result, api, js};

const WORKERS: usize = 4;

struct Backend {
    db: Db,
    objects: ObjectStore,
    assets: Assets,
    /// 测试用的身份、时钟和接口。
    testing: bool,
}

impl Backend {
    fn handle(&self, request: &mut Request) -> Response {
        if self.testing {
            return testing::handle(request, &self.db, &self.objects, &self.assets).unwrap_or_else(Response::from);
        }
        api::handle(request, &User { db: &self.db, objects: &self.objects, id: DEFAULT_USER_ID, now: js::now_ms() }, &self.assets)
    }
}

fn respond(backend: &Backend, mut incoming: tiny_http::Request) -> std::io::Result<()> {
    let method = incoming.method().to_string();
    let target = incoming.url().to_owned();
    let headers = incoming.headers().iter().map(|h| (h.field.to_string(), h.value.to_string())).collect();
    let response = match Request::new(&method, &target, headers, Box::new(incoming.as_reader())) {
        Ok(mut request) => backend.handle(&mut request),
        Err(error) => error.into(),
    };
    let headers = response
        .headers
        .iter()
        .filter(|(name, _)| !name.eq_ignore_ascii_case("content-length"))
        .filter_map(|(name, value)| tiny_http::Header::from_bytes(*name, value.as_bytes()).ok())
        .collect();
    let (body, len): (Box<dyn Read + Send>, usize) = match response.body {
        Body::Empty => (Box::new(std::io::empty()), 0),
        Body::Bytes(bytes) => {
            let len = bytes.len();
            (Box::new(std::io::Cursor::new(bytes)), len)
        }
        Body::File { file, len } => (Box::new(file), usize::try_from(len).unwrap_or(usize::MAX)),
    };
    // 长度已知，大文件也带 content-length，不改用分块传输。
    incoming.respond(tiny_http::Response::new(response.status.into(), headers, body, Some(len), None).with_chunked_threshold(usize::MAX))
}

/// 命令行参数。
struct Options {
    data_dir: PathBuf,
    assets: PathBuf,
    migrations: PathBuf,
    port: u16,
    testing: bool,
}

fn options() -> Option<Options> {
    let mut args = std::env::args().skip(1);
    let mut options =
        Options { data_dir: args.next()?.into(), assets: args.next()?.into(), migrations: args.next()?.into(), port: 0, testing: false };
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--testing" => options.testing = true,
            "--port" => options.port = args.next()?.parse().ok()?,
            _ => return None,
        }
    }
    Some(options)
}

fn open(options: Options) -> Result<Backend> {
    std::fs::create_dir_all(&options.data_dir)?;
    let db = Db::open(&options.data_dir.join(data_files::DATABASE_FILE))?;
    migrate::apply_migrations(&db, &options.migrations)?;
    Ok(Backend {
        db,
        objects: ObjectStore::new(&options.data_dir.join(data_files::ATTACHMENTS_DIR))?,
        assets: Assets::new(options.assets),
        testing: options.testing,
    })
}

fn main() -> ExitCode {
    let Some(options) = options() else {
        eprintln!("usage: workbench-server <data-dir> <assets-dir> <migrations-dir> [--testing] [--port N]");
        return ExitCode::from(2);
    };
    match serve(options) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn serve(options: Options) -> Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", options.port))?;
    let backend = Arc::new(open(options)?);
    let address = listener.local_addr()?;
    let server = Arc::new(tiny_http::Server::from_listener(listener, None).map_err(|error| AppError::internal(error.to_string()))?);
    for _ in 0..WORKERS {
        let (server, backend) = (Arc::clone(&server), Arc::clone(&backend));
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                if let Err(error) = respond(&backend, request) {
                    eprintln!("response not sent: {error}");
                }
            }
        });
    }
    println!("http://{address}");
    std::io::copy(&mut std::io::stdin(), &mut std::io::sink())?;
    Ok(())
}
