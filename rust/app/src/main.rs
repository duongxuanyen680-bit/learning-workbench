#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod address;
mod app;
mod bounds;
mod calls;
mod instance;
mod links;
mod paths;
mod protocol;
mod shell;

use crate::app::App;
use crate::calls::Call;
use crate::instance::Instance;
use crate::paths::{AppPaths, user_data_dir};
use workbench_desktop::diagnostics::{Diagnostics, Phase};

/// 浏览器组件自己的缓存，不和旧版的文件混在一起。
const WEBVIEW_FOLDER: &str = "webview";

fn start() -> Result<(), String> {
    let paths = AppPaths::find()?;
    let user_data = user_data_dir(std::env::args_os().skip(1))?;
    std::fs::create_dir_all(&user_data).map_err(|error| format!("用户数据目录不可用。{error}"))?;
    let only = match instance::claim(&user_data) {
        Ok(Instance::Already) => return Ok(()),
        Ok(Instance::First(listener)) => Some(listener),
        // 工作区自己还有锁，少了这一层也不会两份同时写。
        Err(error) => {
            Diagnostics::new(&user_data, env!("CARGO_PKG_VERSION")).failure(Phase::Startup, &error.into());
            None
        }
    };

    let (event_loop, ui) = shell::prepare();
    let app = App::new(&paths, &user_data, ui.clone())?;
    if let Some(listener) = only {
        let app = app.clone();
        std::thread::spawn(move || instance::serve(&listener, || app.wake()));
    }
    app.start();
    shell::run(event_loop, ui, app.into_host(), Call::NAMES, &user_data.join(WEBVIEW_FOLDER)).map_err(|error| error.to_string())
}

fn main() -> std::process::ExitCode {
    let Err(message) = start() else { return std::process::ExitCode::SUCCESS };
    app::show_error(&message);
    std::process::ExitCode::FAILURE
}
