//! 试验用：只接资料库接口，检查窗口本身。
use crate::shell::{self, EditorLink, Host, Mode, Ui};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use workbench_core::dal::{User, db::Db};
use workbench_core::domain::ids::DEFAULT_USER_ID;
use workbench_core::http::{Request, Response};
use workbench_core::js::{self, Value};
use workbench_core::runtime::{assets::Assets, data_files, migrate, object_store::ObjectStore};
use workbench_core::api;
use workbench_desktop::editor::{EditorHandshake, PageId, SAVE_TIMEOUT};
use workbench_desktop::window_state::{WindowState, WorkArea, sanitize_window_bounds};

struct Trial { db: Db, objects: ObjectStore, assets: Assets, ui: Ui, editor: EditorHandshake, quitting: AtomicBool, stand: PathBuf }

impl Host for Trial {
    fn api(&self, request: &mut Request) -> Response {
        api::handle(request, &User { db: &self.db, objects: &self.objects, id: DEFAULT_USER_ID, now: js::now_ms() }, &self.assets)
    }
    fn desktop_api(&self, _: &mut Request) -> Response { Response::not_found() }
    fn stand(&self, id: &str, request: &mut Request) -> Response {
        eprintln!("STAND {id} {}", request.path());
        match std::fs::read(self.stand.join(request.path().trim_start_matches('/'))) {
            Ok(bytes) => Response::new(200, "text/html; charset=utf-8", bytes).header("content-security-policy", "default-src 'self' 'unsafe-inline'"),
            Err(_) => Response::not_found(),
        }
    }
    fn stand_blocked(&self, id: &str, target: &str) { eprintln!("BLOCKED {id} {target}"); }
    fn has_stand(&self, _: &str) -> bool { true }
    fn page_of(&self, token: &str) -> Option<PageId> { self.ui.page_of(token) }
    fn call(&self, page: PageId, name: &str, args: &[Value]) -> Result<Value, String> {
        eprintln!("CALL {page} {name} {}", js::to_json(args));
        match name {
            "saveReady" => self.editor.ready(page),
            "saveResult" => self.editor.result(page, args[0].as_str().unwrap_or(""), args[1].as_bool() == Some(true)),
            "reload" => { let ok = self.editor.save(); eprintln!("SAVED {ok}"); if ok { self.ui.reload(); } }
            _ => {}
        }
        Ok(Value::Null)
    }
    fn page_gone(&self, page: PageId) { eprintln!("GONE {page}"); self.editor.forget(page); }
    fn mode(&self) -> Option<Mode> { Some(Mode::Ready) }
    fn quitting(&self) -> bool { self.quitting.load(Ordering::Relaxed) }
    fn quit(&self) { self.quitting.store(true, Ordering::Relaxed); self.ui.exit(); }
    fn bounds(&self, areas: &[WorkArea]) -> WindowState { sanitize_window_bounds(None, areas) }
    fn bounds_changed(&self, state: WindowState) { eprintln!("BOUNDS {state:?}"); }
    fn open_external(&self, url: &str) { eprintln!("EXTERNAL {url}"); }
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1).map(PathBuf::from);
    let (data, web, migrations) = (args.next().ok_or("data")?, args.next().ok_or("web")?, args.next().ok_or("migrations")?);
    std::fs::create_dir_all(&data)?;
    let db = Db::open(&data.join(data_files::DATABASE_FILE))?;
    migrate::apply_migrations(&db, &migrations)?;
    let (event_loop, ui) = shell::prepare();
    ui.reveal();
    let host = Arc::new(Trial {
        db, objects: ObjectStore::new(&data.join(data_files::ATTACHMENTS_DIR))?, assets: Assets::new(web),
        editor: EditorHandshake::new(Box::new(EditorLink(ui.clone())), SAVE_TIMEOUT), ui: ui.clone(), quitting: AtomicBool::new(false), stand: data.join("stand"),
    });
    if let Ok(steps) = std::env::var("PROBE") {
        let ui = ui.clone();
        std::thread::spawn(move || for step in steps.split("//NEXT") {
            std::thread::sleep(std::time::Duration::from_secs(4));
            eprintln!("-- step");
            ui.probe(step.to_owned());
        });
    }
    shell::run(event_loop, ui, host, &["getStartupState"], &data.join("webview"))?;
    Ok(())
}
