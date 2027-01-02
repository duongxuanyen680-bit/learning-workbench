//! 主窗口和恢复窗口。同一时刻只有一个在用，显示哪个由启动状态决定。
//!
//! 窗口只能在主线程上操作，其他线程通过 `Ui` 把要做的事送过来。

use crate::address::{ENTRY, LOCAL_HTML, ORIGIN, RECOVERY_ENTRY, SHARED_ORIGIN, STAND, WORKBENCH, blob_owner, in_workbench, stand_id};
use crate::downloads::Downloads;
use crate::protocol::{self, Workers};
use crate::rehearsal::{self, Picker};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, mpsc};
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop, EventLoopProxy, EventLoopWindowTarget};
use tao::window::{Fullscreen, Theme, Window, WindowBuilder, WindowId};
use workbench_core::http::{Request, Response};
use workbench_core::js::{Value, to_json};
use workbench_desktop::assistant::Question;
use workbench_desktop::editor::{EditorPage, PageId, Silence};
use workbench_desktop::window_state::{Position, WindowState, WorkArea};
use wry::{NewWindowResponse, PageLoadEvent, WebContext, WebView, WebViewBuilder};

const DARK: (u8, u8, u8, u8) = (0x16, 0x16, 0x17, 0xff);
const LIGHT: (u8, u8, u8, u8) = (0xff, 0xff, 0xff, 0xff);
const ZOOM_STEP: f64 = 1.1;
const ZOOM_RANGE: (f64, f64) = (0.25, 5.0);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Ready,
    Recovery,
}

/// 窗口需要业务部分回答的事。
pub trait Host: Send + Sync {
    /// 网页文件和资料库接口。
    fn api(&self, request: &mut Request) -> Response;
    /// `/api/desktop` 和 `/api/kaoyan`，可能要排队。
    fn desktop_api(&self, request: &mut Request) -> Response;
    fn stand(&self, id: &str, request: &mut Request) -> Response;
    fn stand_blocked(&self, id: &str, target: &str);
    fn has_stand(&self, id: &str) -> bool;
    fn page_of(&self, token: &str) -> Option<PageId>;
    /// 返回 JSON 文本，出错时是给用户看的原因。
    fn call(&self, page: PageId, name: &str, args: &[Value]) -> Result<String, String>;
    /// 页面换掉或关闭了。
    fn page_gone(&self, page: PageId);
    /// 窗口能显示什么。还没启动完时为空。
    fn mode(&self) -> Option<Mode>;
    fn quitting(&self) -> bool;
    /// 用户关掉了最后一个窗口，或者主窗口请求关闭。
    fn quit(&self);
    fn bounds(&self, areas: &[WorkArea]) -> WindowState;
    fn bounds_changed(&self, state: WindowState);
    fn open_external(&self, url: &str);
}

type Step = dyn FnOnce(&mut Shell, &EventLoopWindowTarget<Task>) + Send;

/// 要在主线程上做的一件事。
pub struct Task(Box<Step>);

/// 从任意线程操作窗口。
#[derive(Clone)]
pub struct Ui {
    proxy: EventLoopProxy<Task>,
    tokens: Arc<Mutex<HashMap<String, PageId>>>,
    downloads: Arc<Downloads>,
}

impl Ui {
    fn run(&self, task: impl FnOnce(&mut Shell, &EventLoopWindowTarget<Task>) + Send + 'static) {
        // 事件循环结束后窗口已经不在，丢弃即可。
        let _ = self.proxy.send_event(Task(Box::new(task)));
    }

    /// 等主线程给出结果。不能在主线程上调用。
    fn ask<T: Send + 'static>(&self, task: impl FnOnce(&mut Shell) -> T + Send + 'static) -> Option<T> {
        let (send, receive) = mpsc::channel();
        self.run(move |shell, _| {
            let _ = send.send(task(shell));
        });
        receive.recv().ok()
    }

    pub fn page_of(&self, token: &str) -> Option<PageId> {
        self.tokens.lock().get(token).copied()
    }

    /// 唤回窗口。窗口已关闭则按启动状态重建。
    pub fn reveal(&self) {
        self.run(|shell, target| shell.reveal(target));
    }

    /// 工作区重新可用，从恢复窗口回到主窗口。
    pub fn leave_recovery(&self) {
        self.run(|shell, target| {
            let old = shell.recovery.take();
            shell.open(target, Mode::Ready);
            shell.close(old);
        });
    }

    /// 工作区打不开了，换成恢复窗口。
    pub fn enter_recovery(&self) {
        self.run(|shell, target| {
            let old = shell.main.take();
            shell.open(target, Mode::Recovery);
            shell.close(old);
        });
    }

    pub fn is_main(&self, page: PageId) -> bool {
        self.ask(move |shell| shell.main.as_ref().is_some_and(|open| open.page == page)).unwrap_or(false)
    }

    /// 给页面发一条通知。
    pub fn emit(&self, page: PageId, channel: &'static str, payload: String) {
        self.run(move |shell, _| {
            if let Some(open) = shell.find(page) {
                let _ = open.view.evaluate_script(&format!("window.workbenchDesktopEmit?.({}, {payload})", to_json(channel)));
            }
        });
    }

    /// 给主窗口发一条通知。
    pub fn notify(&self, channel: &'static str, payload: String) {
        self.run(move |shell, _| {
            if let Some(open) = &shell.main {
                let _ = open.view.evaluate_script(&format!("window.workbenchDesktopEmit?.({}, {payload})", to_json(channel)));
            }
        });
    }

    /// 换了工作区，页面从头载入。
    pub fn load_entry(&self, page: PageId) {
        self.run(move |shell, _| {
            if let Some(open) = shell.find(page) {
                let _ = open.view.load_url(open.entry);
            }
        });
    }

    /// 重新载入正在显示的窗口。调用方先保存。
    pub fn reload(&self) {
        self.run(|shell, _| {
            if let Some(open) = shell.shown() {
                let _ = open.view.reload();
            }
        });
    }

    /// 卡住的页面不理会重新载入，所以在原来的窗口里换一个新的。
    pub fn restart_page(&self) {
        self.run(|shell, _| shell.restart());
    }

    pub fn zoom(&self, page: PageId, change: Zoom) {
        self.run(move |shell, _| {
            if let Some(open) = shell.find_mut(page) {
                open.zoom = match change {
                    Zoom::Reset => 1.0,
                    Zoom::In => open.zoom * ZOOM_STEP,
                    Zoom::Out => open.zoom / ZOOM_STEP,
                }
                .clamp(ZOOM_RANGE.0, ZOOM_RANGE.1);
                let _ = open.view.zoom(open.zoom);
            }
        });
    }

    pub fn toggle_fullscreen(&self, page: PageId) {
        self.run(move |shell, _| {
            if let Some(open) = shell.find(page) {
                let next = open.window.fullscreen().is_none().then_some(Fullscreen::Borderless(None));
                open.window.set_fullscreen(next);
            }
        });
    }

    /// 在页面所在的窗口上打开选择框。窗口不在时用没有归属的选择框。
    pub fn picker(&self, page: PageId) -> Picker {
        let dialog = self.ask(move |shell| {
            let dialog = rfd::FileDialog::new();
            shell.find(page).map_or_else(|| dialog.clone(), |open| dialog.clone().set_parent(&open.window))
        });
        Picker(dialog.unwrap_or_default())
    }

    /// 下载结束，问保存位置。
    fn downloaded(&self, file: Option<PathBuf>) {
        let result = match file {
            Some(file) => self.downloads.finish(&file, |name| {
                let dialog = self
                    .ask(|shell| {
                        let dialog = rfd::FileDialog::new();
                        shell.shown().map_or_else(|| dialog.clone(), |open| dialog.clone().set_parent(&open.window))
                    })
                    .unwrap_or_default()
                    .set_title("另存为")
                    .set_file_name(name);
                match Path::new(name).extension().and_then(OsStr::to_str) {
                    Some(kind) => dialog.add_filter(format!("{} 文件", kind.to_uppercase()), &[kind]).add_filter("所有文件", &["*"]),
                    None => dialog,
                }
                .save_file()
            }),
            None => Err("下载中断了。".into()),
        };
        if let (Err(error), Some(Some(dialog))) =
            (result, self.ask(|shell| shell.shown().map(|open| rfd::MessageDialog::new().set_parent(&open.window))))
        {
            dialog.set_level(rfd::MessageLevel::Error).set_title("没能保存下载的文件").set_description(error).show();
        }
    }

    /// 在主窗口上请本人确认。主窗口不在时算拒绝。
    pub fn confirm(&self, question: &Question) -> bool {
        if let Some(answer) = rehearsal::confirm(&question.detail) {
            return answer;
        }
        let Some(Some(dialog)) = self.ask(|shell| shell.main.as_ref().map(|open| rfd::MessageDialog::new().set_parent(&open.window)))
        else {
            return false;
        };
        // Windows 默认选中第一个按钮，关闭时另有答复。Linux 把关闭当作第二个按钮。两边都要落在拒绝上。
        let (first, second) = if cfg!(windows) { (question.decline, question.accept) } else { (question.accept, question.decline) };
        let detail = if cfg!(windows) { break_paths(&question.detail) } else { question.detail.clone() };
        let answer = dialog
            .set_level(rfd::MessageLevel::Warning)
            .set_title(question.title)
            .set_description(format!("{}\n\n{detail}", question.message))
            .set_buttons(rfd::MessageButtons::OkCancelCustom(first.into(), second.into()))
            .show();
        answer == rfd::MessageDialogResult::Custom(question.accept.into())
    }

    /// 页面卡住或崩溃时问用户怎么办。关掉提示算继续等。
    pub fn page_silent(&self) -> Silence {
        const WAIT: &str = "继续等待";
        const RELOAD: &str = "重新加载";
        const LEAVE: &str = "退出";
        let dialog = self.ask(|shell| {
            let dialog = rfd::MessageDialog::new();
            shell.shown().map_or_else(|| dialog.clone(), |open| dialog.clone().set_parent(&open.window))
        });
        // Linux 把关闭当作第三个按钮，Windows 另有答复。
        let (first, second, third) = if cfg!(windows) { (WAIT, RELOAD, LEAVE) } else { (RELOAD, LEAVE, WAIT) };
        let answer = dialog
            .unwrap_or_default()
            .set_level(rfd::MessageLevel::Warning)
            .set_title("学习工作台")
            .set_description("工作台长时间没有响应\n\n重新加载或退出可能丢失尚未保存的输入。已保存的数据可在重新打开后查看。")
            .set_buttons(rfd::MessageButtons::YesNoCancelCustom(first.into(), second.into(), third.into()))
            .show();
        match answer {
            rfd::MessageDialogResult::Custom(choice) if choice == RELOAD => Silence::Reload,
            rfd::MessageDialogResult::Custom(choice) if choice == LEAVE => Silence::Leave,
            _ => Silence::Wait,
        }
    }

    /// 收尾完成，结束事件循环。
    pub fn exit(&self) {
        self.run(|shell, _| {
            shell.ui.downloads.settle();
            shell.exiting = true;
        });
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Zoom {
    Reset,
    In,
    Out,
}

pub struct EditorLink(pub Ui);

impl EditorPage for EditorLink {
    fn save(&self, page: PageId, nonce: &str) {
        self.0.emit(page, "save", to_json(nonce));
    }
    fn resume(&self, page: PageId) {
        self.0.emit(page, "resume", "null".into());
    }
    fn silent(&self, _: PageId) -> Silence {
        self.0.page_silent()
    }
    fn restart(&self) {
        self.0.restart_page();
    }
    fn leave(&self) {
        self.0.run(|shell, _| shell.host.quit());
    }
}

struct Open {
    // 先于窗口释放。
    view: WebView,
    window: Window,
    page: PageId,
    token: String,
    entry: &'static str,
    zoom: f64,
    /// 还原后的位置和大小。恢复窗口不记。
    bounds: Option<WindowState>,
    /// 位置或大小变了，还没读新值。
    moved: bool,
}

pub struct Shell {
    host: Arc<dyn Host>,
    ui: Ui,
    workers: Arc<Workers>,
    context: WebContext,
    protocols_registered: bool,
    calls: &'static [&'static str],
    main: Option<Open>,
    recovery: Option<Open>,
    exiting: bool,
}

fn script(source: &str, calls: &[&str], token: &str) -> String {
    source
        .replace("__TOKEN__", &to_json(token))
        .replace("__CALLS__", &to_json(calls))
        .replace("__STAND__", &to_json(&[STAND.0, STAND.1]))
        .replace("__SHARED_ORIGIN__", &to_json(SHARED_ORIGIN))
}

fn stand_script() -> String {
    let (start, end) = STAND;
    let check = format!("((href) => startsWith(href, {}) && includes(href, {}))", to_json(start), to_json(end));
    include_str!("stand.js").replace("__IS_STAND__", &check)
}

/// 窗口只能停在工作台自己的页面。页面内文件的下载也会问到这里，Linux 上子框的跳转也一样，
/// 所以放行已登记的展台网页和页面生成的文件。
fn may_navigate(host: &dyn Host, url: &str) -> bool {
    let url = blob_owner(url).unwrap_or(url);
    in_workbench(url, ORIGIN).is_some()
        || in_workbench(url, SHARED_ORIGIN).is_some()
        || (cfg!(not(windows)) && (url == "about:blank" || stand_id(url).is_some_and(|id| host.has_stand(id))))
}

impl Shell {
    fn find(&self, page: PageId) -> Option<&Open> {
        self.main.iter().chain(&self.recovery).find(|open| open.page == page)
    }

    fn find_mut(&mut self, page: PageId) -> Option<&mut Open> {
        self.main.iter_mut().chain(&mut self.recovery).find(|open| open.page == page)
    }

    fn shown(&self) -> Option<&Open> {
        self.main.as_ref().or(self.recovery.as_ref())
    }

    fn reveal(&mut self, target: &EventLoopWindowTarget<Task>) {
        if self.host.quitting() {
            return;
        }
        if let Some(open) = self.shown() {
            if open.window.is_minimized() {
                open.window.set_minimized(false);
            }
            open.window.set_visible(true);
            open.window.set_focus();
        } else if let Some(mode) = self.host.mode() {
            self.open(target, mode);
        }
    }

    fn close(&self, open: Option<Open>) {
        if let Some(open) = open {
            self.forget(&open.token, open.page);
        }
    }

    fn forget(&self, token: &str, page: PageId) {
        self.ui.tokens.lock().remove(token);
        self.host.page_gone(page);
    }

    /// 窗口留着，页面换成新的，停在原来的地址。
    fn restart(&mut self) {
        let (old, mode) = match self.main.take() {
            Some(open) => (open, Mode::Ready),
            None => match self.recovery.take() {
                Some(open) => (open, Mode::Recovery),
                None => return,
            },
        };
        let Open { view, window, page, token, entry, zoom, bounds, moved } = old;
        let address = view.url().ok().filter(|url| in_workbench(url, ORIGIN).is_some()).unwrap_or_else(|| entry.to_owned());
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::WebViewExt;
            use wry::WebViewExtUnix;
            view.webview().terminate_web_process();
        }
        // 新旧两个不能同时在一个窗口里：旧的释放时会摘掉窗口上跟随大小变化的处理。
        drop(view);
        self.forget(&token, page);
        let opened = self.browse(&window, &address).map(|(view, page, token)| {
            let _ = view.zoom(zoom);
            Open { view, window, page, token, entry, zoom, bounds, moved }
        });
        self.show(opened, mode);
    }

    fn open(&mut self, target: &EventLoopWindowTarget<Task>, mode: Mode) {
        if self.host.quitting() {
            return;
        }
        let opened = self.build(target, mode);
        self.show(opened, mode);
    }

    fn show(&mut self, opened: Result<Open, Box<dyn std::error::Error>>, mode: Mode) {
        match opened {
            Ok(open) if mode == Mode::Ready => self.main = Some(open),
            Ok(open) => self.recovery = Some(open),
            Err(error) => {
                rfd::MessageDialog::new()
                    .set_level(rfd::MessageLevel::Error)
                    .set_title("工作台启动失败")
                    .set_description(format!("窗口没能打开。{error}"))
                    .show();
                self.host.quit();
            }
        }
    }

    fn window(&self, target: &EventLoopWindowTarget<Task>, mode: Mode) -> Result<(Window, Option<WindowState>), tao::error::OsError> {
        let (builder, bounds) = match mode {
            Mode::Recovery => (WindowBuilder::new().with_title("恢复工作区").with_inner_size(LogicalSize::new(720.0, 580.0)), None),
            Mode::Ready => {
                let areas: Vec<_> = target.available_monitors().map(|monitor| work_area(&monitor)).collect();
                let state = self.host.bounds(&areas);
                let builder = WindowBuilder::new()
                    .with_title("学习工作台")
                    .with_inner_size(LogicalSize::new(state.width, state.height))
                    .with_maximized(state.maximized);
                let builder = match state.position {
                    Some(Position { x, y }) => builder.with_position(LogicalPosition::new(x, y)),
                    None => builder,
                };
                (builder, Some(state))
            }
        };
        Ok((builder.build(target)?, bounds))
    }

    fn build(&mut self, target: &EventLoopWindowTarget<Task>, mode: Mode) -> Result<Open, Box<dyn std::error::Error>> {
        let (window, bounds) = self.window(target, mode)?;
        let entry = match mode {
            Mode::Ready => ENTRY,
            Mode::Recovery => RECOVERY_ENTRY,
        };
        let (view, page, token) = self.browse(&window, entry)?;
        Ok(Open { view, window, page, token, entry, zoom: 1.0, bounds, moved: false })
    }

    /// 在窗口里放一个新页面。
    fn browse(&mut self, window: &Window, address: &str) -> Result<(WebView, PageId, String), Box<dyn std::error::Error>> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let page = NEXT.fetch_add(1, Ordering::Relaxed);
        let token = workbench_core::js::random_uuid();
        // 页面画出来之前窗口先是这个颜色，深色模式下打开时不闪白。值与 apps/web/src/ui/tokens.css 的 --page 一致。
        let background = if window.theme() == Theme::Dark { DARK } else { LIGHT };
        window.set_background_color(Some(background));

        let mut builder = WebViewBuilder::new_with_web_context(&mut self.context)
            .with_background_color(background)
            .with_initialization_script_for_main_only(script(include_str!("bridge.js"), self.calls, &token), true)
            .with_initialization_script_for_main_only(stand_script(), false)
            .with_initialization_script_for_main_only(include_str!("menu.js"), false)
            .with_navigation_handler({
                let host = Arc::clone(&self.host);
                move |url| may_navigate(&*host, &url)
            })
            .with_new_window_req_handler({
                let (host, ui) = (Arc::clone(&self.host), self.ui.clone());
                move |url, _| {
                    open_window(&*host, &ui, page, &url);
                    NewWindowResponse::Deny
                }
            })
            .with_on_page_load_handler({
                let host = Arc::clone(&self.host);
                move |event, _| {
                    if matches!(event, PageLoadEvent::Started) {
                        host.page_gone(page);
                    }
                }
            })
            .with_hotkeys_zoom(false)
            .with_url(address);
        // Linux 上协议和下载登记在整个浏览器上下文里，只能登记一次，后开的窗口沿用同一份。
        if cfg!(windows) || !std::mem::replace(&mut self.protocols_registered, true) {
            let (host, workers) = (Arc::clone(&self.host), Arc::clone(&self.workers));
            builder = builder.with_asynchronous_custom_protocol(WORKBENCH.into(), move |_, request, responder| {
                protocol::workbench(&host, &workers, request, responder);
            });
            let (host, workers) = (Arc::clone(&self.host), Arc::clone(&self.workers));
            builder = builder.with_asynchronous_custom_protocol(LOCAL_HTML.into(), move |_, request, responder| {
                protocol::local_html(&host, &workers, request, responder);
            });
            let downloads = Arc::clone(&self.ui.downloads);
            builder = builder.with_download_started_handler(move |_, path| downloads.begin(path));
            let (host, ui) = (Arc::clone(&self.host), self.ui.clone());
            builder = builder.with_download_completed_handler(move |_, file, _| {
                let ui = ui.clone();
                // 退出时中断的下载不用再提示。
                if !host.quitting() {
                    std::thread::spawn(move || ui.downloaded(file));
                }
            });
        }
        #[cfg(not(windows))]
        let builder = builder.with_initialization_script_for_main_only(include_str!("downloads.js"), false);
        let view = attach(builder, window)?;
        #[cfg(target_os = "linux")]
        forget_on_crash(&view, Arc::clone(&self.host), page);
        self.ui.tokens.lock().insert(token.clone(), page);
        Ok((view, page, token))
    }

    fn window_event(&mut self, id: WindowId, event: &WindowEvent) {
        let is_main = self.main.as_ref().is_some_and(|open| open.window.id() == id);
        match event {
            WindowEvent::CloseRequested if is_main && self.host.mode() == Some(Mode::Ready) => self.host.quit(),
            WindowEvent::CloseRequested => {
                let old = if is_main { self.main.take() } else { self.recovery.take_if(|open| open.window.id() == id) };
                self.close(old);
                if self.shown().is_none() {
                    self.host.quit();
                }
            }
            WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                // Windows 先报告新的大小，后标记为最大化。等这一轮消息处理完再读，否则会把最大化的大小当成平常的。
                if let Some(open) = self.main.as_mut().filter(|open| is_main && !open.moved) {
                    open.moved = true;
                    self.ui.run(|shell, _| shell.note_bounds());
                }
            }
            _ => {}
        }
    }

    fn note_bounds(&mut self) {
        let Some(open) = &mut self.main else { return };
        open.moved = false;
        if let Some(state) = current_bounds(&open.window, open.bounds.as_ref()) {
            open.bounds = Some(state);
            self.host.bounds_changed(state);
        }
    }
}

#[cfg(target_os = "linux")]
fn attach(builder: WebViewBuilder, window: &Window) -> Result<WebView, Box<dyn std::error::Error>> {
    use tao::platform::unix::WindowExtUnix;
    use wry::WebViewBuilderExtUnix;
    Ok(builder.build_gtk(window.default_vbox().ok_or("窗口没有容器")?)?)
}

/// 页面进程没了就不再等它保存，这样窗口还能关掉。Windows 上的同类通知要用 `unsafe`，改由保存前的问询发现。
#[cfg(target_os = "linux")]
fn forget_on_crash(view: &WebView, host: Arc<dyn Host>, page: PageId) {
    use webkit2gtk::WebViewExt;
    use wry::WebViewExtUnix;
    view.webview().connect_web_process_terminated(move |_, _| host.page_gone(page));
}

#[cfg(windows)]
fn attach(builder: WebViewBuilder, window: &Window) -> Result<WebView, Box<dyn std::error::Error>> {
    use wry::WebViewBuilderExtWindows;
    // 自带的快捷键会跳过保存直接刷新，缩放和刷新由页面脚本接管。
    Ok(builder.with_https_scheme(true).with_browser_accelerator_keys(false).with_default_context_menus(false).build(window)?)
}

/// 页面要求打开新窗口。只有一个窗口，工作台自己的链接就在这里打开，外部链接交给系统浏览器。
fn open_window(host: &dyn Host, ui: &Ui, page: PageId, url: &str) {
    if let Some(rest) = in_workbench(url, ORIGIN).or_else(|| in_workbench(url, SHARED_ORIGIN)) {
        // 由网页自己跳转，地址相同时也不会重新载入。写 `location.hash` 的话，地址相同时什么也不发生，页面没法重新定位。
        if let Some(hash) = rest.find('#').and_then(|at| rest.get(at..)) {
            let script = format!("window.location.href = {}; undefined", to_json(hash));
            ui.run(move |shell, _| {
                if let Some(open) = shell.find(page) {
                    let _ = open.view.evaluate_script(&script);
                }
            });
        }
    } else if url.starts_with("http://") || url.starts_with("https://") {
        host.open_external(url);
    }
}

fn work_area(monitor: &tao::monitor::MonitorHandle) -> WorkArea {
    let scale = monitor.scale_factor();
    let (size, position) = (monitor.size().to_logical::<f64>(scale), monitor.position().to_logical::<f64>(scale));
    WorkArea { x: position.x, y: position.y, width: size.width, height: size.height }
}

/// 最大化或最小化时保留还原后的位置和大小。
fn current_bounds(window: &Window, last: Option<&WindowState>) -> Option<WindowState> {
    if window.is_minimized() || window.fullscreen().is_some() {
        return None;
    }
    if window.is_maximized() {
        return last.map(|state| WindowState { maximized: true, ..*state });
    }
    let scale = window.scale_factor();
    let size = window.inner_size().to_logical::<f64>(scale);
    let position = window.outer_position().ok().map(|at| at.to_logical::<f64>(scale));
    Some(WindowState {
        width: size.width,
        height: size.height,
        position: position.map(|at| Position { x: at.x, y: at.y }),
        maximized: false,
    })
}

/// Windows 的提示框会用省略号缩短放不下的路径。先折成几行，要确认的路径才看得全。
fn break_paths(text: &str) -> String {
    const WIDTH: usize = 40;
    let width = |text: &str| text.chars().map(|c| if c.is_ascii() { 1 } else { 2 }).sum::<usize>();
    let mut out = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        if !line.contains('\\') {
            out.push_str(line);
            continue;
        }
        let mut used = 0;
        for part in line.split_inclusive('\\') {
            if used > 0 && used + width(part) > WIDTH {
                out.push('\n');
                used = 0;
            }
            for c in part.chars() {
                let next = if c.is_ascii() { 1 } else { 2 };
                if c != '\n' && used + next > WIDTH {
                    out.push('\n');
                    used = 0;
                }
                out.push(c);
                used += next;
            }
        }
    }
    out
}

/// 创建事件循环。在 `run` 之前就可以用 `Ui` 排入要做的事。
pub fn prepare(downloads: Downloads) -> (EventLoop<Task>, Ui) {
    let event_loop = tao::event_loop::EventLoopBuilder::<Task>::with_user_event().build();
    let ui = Ui { proxy: event_loop.create_proxy(), tokens: Arc::default(), downloads: Arc::new(downloads) };
    (event_loop, ui)
}

/// 运行到 `Ui::exit`。浏览器组件自己的数据放在 `storage`。
pub fn run(
    event_loop: EventLoop<Task>,
    ui: Ui,
    host: Arc<dyn Host>,
    calls: &'static [&'static str],
    storage: &Path,
) -> std::io::Result<()> {
    let workers = Arc::new(Workers::start()?);
    let context = WebContext::new(Some(storage.to_owned()));
    let mut shell = Shell { host, ui, workers, context, protocols_registered: false, calls, main: None, recovery: None, exiting: false };
    event_loop.run(move |event, target, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(Task(task)) => task(&mut shell, target),
            Event::WindowEvent { window_id, event, .. } => shell.window_event(window_id, &event),
            _ => {}
        }
        if shell.exiting {
            *flow = ControlFlow::Exit;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_paths_are_broken_into_lines_without_losing_anything() {
        let long = format!("D:\\学习资料\\{}\\考研题库\\profile.json", "很长的文件夹名".repeat(6));
        let text =
            format!("题库配置（profile.json）\n{long}\n\n说明文字不含路径，很长也不用折行，交给提示框自己处理，这里只要原样留着就可以了。");
        let broken = break_paths(&text);
        assert_eq!(broken.replace('\n', ""), text.replace('\n', ""));
        for line in broken.lines().filter(|line| !line.starts_with("说明")) {
            assert!(line.chars().map(|c| if c.is_ascii() { 1 } else { 2 }).sum::<usize>() <= 40, "{line}");
        }
        assert!(broken.ends_with(text.lines().last().unwrap()));
        assert_eq!(break_paths("脚本目录\nC:\\题库\\skills\n"), "脚本目录\nC:\\题库\\skills\n");
    }
}
