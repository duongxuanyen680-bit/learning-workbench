//! 桌面窗口。页面由系统自带的浏览器组件显示，请求直接交给后端，不经过网络端口。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]


use std::io::{Cursor, Read};
use std::path::PathBuf;
use std::sync::{Arc, mpsc};
use parking_lot::Mutex;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop};
use tao::window::WindowBuilder;
use workbench_core::dal::{User, db::Db};
use workbench_core::domain::ids::DEFAULT_USER_ID;
use workbench_core::http::{Body, Request};
use workbench_core::runtime::{assets::Assets, data_files, migrate, object_store::ObjectStore};
use workbench_core::{api, js};
use wry::{RequestAsyncResponder, WebViewBuilder};

type Job = Box<dyn FnOnce() + Send>;

struct Backend { db: Db, objects: ObjectStore, assets: Assets }

fn answer(backend: &Backend, request: http::Request<Vec<u8>>, responder: RequestAsyncResponder) {
    let (parts, body) = request.into_parts();
    let target = parts.uri.path_and_query().map_or("/", |t| t.as_str()).to_owned();
    let headers = parts.headers.iter().map(|(k, v)| (k.to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect();
    let response = match Request::new(parts.method.as_str(), &target, headers, Box::new(Cursor::new(body))) {
        Ok(mut request) => api::handle(&mut request, &User { db: &backend.db, objects: &backend.objects, id: DEFAULT_USER_ID, now: js::now_ms() }, &backend.assets),
        Err(error) => error.into(),
    };
    let mut out = http::Response::builder().status(response.status);
    for (name, value) in &response.headers { out = out.header(*name, value.as_ref()); }
    let body = match response.body {
        Body::Empty => Vec::new(),
        Body::Bytes(bytes) => bytes,
        Body::File { mut file, .. } => { let mut b = Vec::new(); let _ = file.read_to_end(&mut b); b }
    };
    if let Ok(response) = out.body(body) { responder.respond(response); }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1).map(PathBuf::from);
    let (data, web, migrations) = (args.next().ok_or("data")?, args.next().ok_or("web")?, args.next().ok_or("migrations")?);
    std::fs::create_dir_all(&data)?;
    let db = Db::open(&data.join(data_files::DATABASE_FILE))?;
    migrate::apply_migrations(&db, &migrations)?;
    let backend = Arc::new(Backend { db, objects: ObjectStore::new(&data.join(data_files::ATTACHMENTS_DIR))?, assets: Assets::new(web) });
    let (send, receive) = mpsc::channel::<Job>();
    let receive = Arc::new(Mutex::new(receive));
    for _ in 0..4 {
        let receive = Arc::clone(&receive);
        std::thread::spawn(move || loop { let job = receive.lock().recv(); match job { Ok(job) => job(), Err(_) => break } });
    }
    let event_loop = EventLoop::new();
    let window = WindowBuilder::new().with_title("学习工作台").with_inner_size(tao::dpi::LogicalSize::new(1280.0, 800.0)).build(&event_loop)?;
    let builder = WebViewBuilder::new()
        .with_asynchronous_custom_protocol("workbench".into(), move |_, request, responder| {
            let backend = Arc::clone(&backend);
            let _ = send.send(Box::new(move || answer(&backend, request, responder)));
        })
        .with_url("workbench://app/");
    #[cfg(target_os = "linux")]
    let _view = { use tao::platform::unix::WindowExtUnix; use wry::WebViewBuilderExtUnix; builder.build_gtk(window.default_vbox().ok_or("vbox")?)? };
    #[cfg(not(target_os = "linux"))]
    let _view = builder.build(&window)?;
    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        if let Event::WindowEvent { event: WindowEvent::CloseRequested, .. } = event { *flow = ControlFlow::Exit; }
    });
}
