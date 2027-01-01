//! 记住主窗口的位置和大小，下次打开时用。

use parking_lot::Mutex;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::time::Duration;
use workbench_desktop::diagnostics::{Diagnostics, Phase};
use workbench_desktop::window_state::{WindowState, WorkArea, read_window_state, sanitize_window_bounds, write_window_state};

/// 拖动时连续变化，停下来这么久再写盘。
const SAVE_DELAY: Duration = Duration::from_millis(300);

struct Last {
    state: Option<WindowState>,
    unsaved: bool,
}

struct Store {
    user_data_dir: PathBuf,
    diagnostics: Arc<Diagnostics>,
    last: Mutex<Last>,
    /// 一次只写一份，后写的总是更新的。
    writing: Mutex<()>,
}

impl Store {
    fn save(&self) {
        let _writing = self.writing.lock();
        let state = {
            let mut last = self.last.lock();
            if !std::mem::take(&mut last.unsaved) {
                return;
            }
            last.state.clone()
        };
        if let Some(Err(error)) = state.map(|state| write_window_state(&self.user_data_dir, &state)) {
            self.diagnostics.failure(Phase::WindowState, &error);
        }
    }
}

pub struct Bounds {
    store: Arc<Store>,
    changed: Sender<()>,
}

impl Bounds {
    pub fn load(user_data_dir: PathBuf, diagnostics: Arc<Diagnostics>) -> Self {
        let last = Mutex::new(Last { state: read_window_state(&user_data_dir), unsaved: false });
        let store = Arc::new(Store { user_data_dir, diagnostics, last, writing: Mutex::default() });
        let (changed, changes) = mpsc::channel();
        let saver = Arc::clone(&store);
        std::thread::spawn(move || {
            while changes.recv().is_ok() {
                loop {
                    match changes.recv_timeout(SAVE_DELAY) {
                        Ok(()) => {}
                        Err(RecvTimeoutError::Timeout) => break saver.save(),
                        Err(RecvTimeoutError::Disconnected) => return,
                    }
                }
            }
        });
        Self { store, changed }
    }

    pub fn fit(&self, areas: &[WorkArea]) -> WindowState {
        sanitize_window_bounds(self.store.last.lock().state.clone(), areas)
    }

    pub fn changed(&self, state: WindowState) {
        *self.store.last.lock() = Last { state: Some(state), unsaved: true };
        // 保存线程和 `changed` 同寿命。
        let _ = self.changed.send(());
    }

    /// 退出前立即保存。
    pub fn flush(&self) {
        self.store.save();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_latest_size_is_saved_once_after_the_window_settles() {
        let dir = tempfile::tempdir().unwrap();
        let bounds = Bounds::load(dir.path().to_owned(), Arc::new(Diagnostics::new(dir.path(), "0.0.0")));
        let state = |width| WindowState { width, height: 700.0, maximized: false, position: None };
        bounds.changed(state(1000.0));
        bounds.changed(state(1100.0));
        assert!(read_window_state(dir.path()).is_none());
        std::thread::sleep(SAVE_DELAY * 3);
        assert_eq!(read_window_state(dir.path()).unwrap().width, 1100.0);
        bounds.changed(state(1200.0));
        bounds.flush();
        assert_eq!(read_window_state(dir.path()).unwrap().width, 1200.0);
    }
}
