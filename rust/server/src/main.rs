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
use workbench_core::http::{Body, Request, Response};
use workbench_core::runtime::open::{self, Runtime};
use workbench_core::{AppError, Result};

const WORKERS: usize = 4;

fn respond(runtime: &Runtime, mut incoming: tiny_http::Request) -> std::io::Result<()> {
    let method = incoming.method().to_string();
    let target = incoming.url().to_owned();
    let headers = incoming.headers().iter().map(|h| (h.field.to_string(), h.value.to_string())).collect();
    let response = match Request::new(&method, &target, headers, Box::new(incoming.as_reader())) {
        Ok(mut request) => runtime.handle(&mut request),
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
struct Args {
    data_dir: PathBuf,
    assets: PathBuf,
    migrations: PathBuf,
    port: u16,
    testing: bool,
}

fn args() -> Option<Args> {
    let mut args = std::env::args().skip(1);
    let mut options =
        Args { data_dir: args.next()?.into(), assets: args.next()?.into(), migrations: args.next()?.into(), port: 0, testing: false };
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--testing" => options.testing = true,
            "--port" => options.port = args.next()?.parse().ok()?,
            _ => return None,
        }
    }
    Some(options)
}

fn open(options: &Args) -> Result<Runtime> {
    let mut runtime = open::Options::new(&options.data_dir, &options.assets, &options.migrations);
    if options.testing {
        runtime.test_handler =
            Some(Box::new(|request, db, objects, assets| testing::handle(request, db, objects, assets).unwrap_or_else(Response::from)));
    }
    Runtime::open(runtime)
}

fn main() -> ExitCode {
    let Some(options) = args() else {
        eprintln!("usage: workbench-server <data-dir> <assets-dir> <migrations-dir> [--testing] [--port N]");
        return ExitCode::from(2);
    };
    match serve(&options) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn serve(options: &Args) -> Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", options.port))?;
    let runtime = Arc::new(open(options)?);
    let address = listener.local_addr()?;
    let server = Arc::new(tiny_http::Server::from_listener(listener, None).map_err(|error| AppError::internal(error.to_string()))?);
    for _ in 0..WORKERS {
        let (server, runtime) = (Arc::clone(&server), Arc::clone(&runtime));
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                if let Err(error) = respond(&runtime, request) {
                    eprintln!("response not sent: {error}");
                }
            }
        });
    }
    println!("http://{address}");
    std::io::copy(&mut std::io::stdin(), &mut std::io::sink())?;
    // 工作线程还拿着运行时，在这里收尾。
    runtime.close()
}
