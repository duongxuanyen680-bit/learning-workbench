//! 离开页面前请编辑器先保存。页面准备好后自己登记，换页或关窗后作废。

use parking_lot::{Condvar, Mutex};
use std::time::{Duration, Instant};

pub const SAVE_TIMEOUT: Duration = Duration::from_secs(30);

/// 一次载入的页面。窗口关闭后编号不会重复使用。
pub type PageId = u64;

/// 把消息送到页面。页面已经不在时什么也不做。
pub trait EditorPage: Send + Sync {
    fn save(&self, page: PageId, nonce: &str);
    fn resume(&self, page: PageId);
}

#[derive(Default)]
struct State {
    editor: Option<PageId>,
    pending: Option<Pending>,
}

struct Pending {
    nonce: String,
    answer: Option<bool>,
}

pub struct EditorHandshake {
    page: Box<dyn EditorPage>,
    timeout: Duration,
    state: Mutex<State>,
    answered: Condvar,
}

impl EditorHandshake {
    pub fn new(page: Box<dyn EditorPage>, timeout: Duration) -> Self {
        Self { page, timeout, state: Mutex::default(), answered: Condvar::new() }
    }

    /// 页面里的编辑器可以接受保存请求了。
    pub fn ready(&self, page: PageId) {
        self.state.lock().editor = Some(page);
    }

    /// 编辑器的答复。不是当前页面或不是这一次请求的，直接忽略。
    pub fn result(&self, page: PageId, nonce: &str, ok: bool) {
        let mut state = self.state.lock();
        if state.editor != Some(page) {
            return;
        }
        if let Some(pending) = state.pending.as_mut().filter(|pending| pending.nonce == nonce) {
            pending.answer.get_or_insert(ok);
            self.answered.notify_all();
        }
    }

    /// 页面换掉或关闭了。
    pub fn forget(&self, page: PageId) {
        let mut state = self.state.lock();
        if state.editor != Some(page) {
            return;
        }
        state.editor = None;
        if let Some(pending) = state.pending.as_mut() {
            pending.answer.get_or_insert(false);
            self.answered.notify_all();
        }
    }

    /// 返回 false 表示没保存成，调用方不能离开。没有编辑器时直接算成功。
    /// 同一时刻只能有一个请求，由调用方排队。不能在窗口线程上调用。
    pub fn save(&self) -> bool {
        let nonce = workbench_core::js::random_uuid();
        let page = {
            let mut state = self.state.lock();
            let Some(page) = state.editor else { return true };
            state.pending = Some(Pending { nonce: nonce.clone(), answer: None });
            page
        };
        self.page.save(page, &nonce);
        let deadline = Instant::now() + self.timeout;
        let mut state = self.state.lock();
        let ok = loop {
            if let Some(answer) = state.pending.as_ref().and_then(|pending| pending.answer) {
                break answer;
            }
            if self.answered.wait_until(&mut state, deadline).timed_out() {
                break state.pending.as_ref().and_then(|pending| pending.answer).unwrap_or(false);
            }
        };
        state.pending = None;
        drop(state);
        if !ok {
            self.resume();
        }
        ok
    }

    /// 没有离开成，让编辑器继续接受输入。
    pub fn resume(&self) {
        let editor = self.state.lock().editor;
        if let Some(page) = editor {
            self.page.resume(page);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, mpsc};

    #[derive(Debug, PartialEq)]
    enum Sent {
        Save(PageId, String),
        Resume(PageId),
    }

    struct Page(mpsc::Sender<Sent>);
    impl EditorPage for Page {
        fn save(&self, page: PageId, nonce: &str) {
            self.0.send(Sent::Save(page, nonce.to_owned())).unwrap();
        }
        fn resume(&self, page: PageId) {
            self.0.send(Sent::Resume(page)).unwrap();
        }
    }

    fn handshake(timeout: Duration) -> (Arc<EditorHandshake>, mpsc::Receiver<Sent>) {
        let (send, receive) = mpsc::channel();
        (Arc::new(EditorHandshake::new(Box::new(Page(send)), timeout)), receive)
    }

    /// 在另一个线程发起保存，返回页面收到的编号。
    fn saving(editor: &Arc<EditorHandshake>, sent: &mpsc::Receiver<Sent>) -> (std::thread::JoinHandle<bool>, String) {
        let asked = Arc::clone(editor);
        let save = std::thread::spawn(move || asked.save());
        let Sent::Save(7, nonce) = sent.recv().unwrap() else { panic!("expected a save request") };
        (save, nonce)
    }

    #[test]
    fn saves_at_once_without_an_editor() {
        assert!(handshake(SAVE_TIMEOUT).0.save());
    }

    #[test]
    fn waits_for_the_answer_of_this_page_and_request() {
        let (editor, sent) = handshake(SAVE_TIMEOUT);
        editor.ready(7);
        let (save, nonce) = saving(&editor, &sent);
        editor.result(8, &nonce, false);
        editor.result(7, "other", false);
        editor.result(7, &nonce, true);
        assert!(save.join().unwrap());
        assert!(sent.try_recv().is_err());
    }

    #[test]
    fn a_refused_save_lets_the_editor_continue() {
        let (editor, sent) = handshake(SAVE_TIMEOUT);
        editor.ready(7);
        let (save, nonce) = saving(&editor, &sent);
        editor.result(7, &nonce, false);
        assert!(!save.join().unwrap());
        assert_eq!(sent.recv().unwrap(), Sent::Resume(7));
    }

    #[test]
    fn a_page_that_goes_away_or_stays_silent_has_not_saved() {
        let (editor, sent) = handshake(SAVE_TIMEOUT);
        editor.ready(7);
        let (save, _) = saving(&editor, &sent);
        editor.forget(8);
        editor.forget(7);
        assert!(!save.join().unwrap());
        assert!(editor.save());

        let (editor, _sent) = handshake(Duration::from_millis(20));
        editor.ready(7);
        assert!(!editor.save());
    }
}
