//! 离开页面前请编辑器先保存。页面准备好后自己登记，换页或关窗后作废。

use parking_lot::{Condvar, Mutex};
use std::time::{Duration, Instant};

pub const SAVE_TIMEOUT: Duration = Duration::from_secs(30);
/// 页面收到请求会立刻回一声，过了这么久还没有，就是卡住或崩溃了。
pub const NOTICE_TIMEOUT: Duration = Duration::from_secs(5);

/// 一次载入的页面。窗口关闭后编号不会重复使用。
pub type PageId = u64;

/// 把消息送到页面。页面已经不在时什么也不做。
pub trait EditorPage: Send + Sync {
    fn save(&self, page: PageId, nonce: &str);
    fn resume(&self, page: PageId);
    /// 页面没有反应，问用户怎么办。
    fn silent(&self, page: PageId) -> Silence;
    /// 不管页面在做什么，重新载入。
    fn restart(&self);
    /// 退出程序。已经在退出时不用再做什么。
    fn leave(&self);
}

/// 请求保存的结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Saved {
    Yes,
    /// 调用方不能离开。
    No,
    /// 用户不等页面，要退出程序。只有退出流程可以继续。
    Abandoned,
}

/// 页面没有反应时用户的选择。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Silence {
    Wait,
    Reload,
    Leave,
}

#[derive(Default)]
struct State {
    editor: Option<PageId>,
    pending: Option<Pending>,
}

struct Pending {
    nonce: String,
    noticed: bool,
    answer: Option<bool>,
}

impl Pending {
    /// 页面有反应。
    fn heard(&self) -> bool {
        self.noticed || self.answer.is_some()
    }
}

pub struct EditorHandshake {
    page: Box<dyn EditorPage>,
    notice: Duration,
    timeout: Duration,
    state: Mutex<State>,
    answered: Condvar,
}

impl EditorHandshake {
    pub fn new(page: Box<dyn EditorPage>, notice: Duration, timeout: Duration) -> Self {
        Self { page, notice, timeout, state: Mutex::default(), answered: Condvar::new() }
    }

    /// 页面里的编辑器可以接受保存请求了。
    pub fn ready(&self, page: PageId) {
        self.state.lock().editor = Some(page);
    }

    /// 页面收到了保存请求，正在保存。
    pub fn noticed(&self, page: PageId, nonce: &str) {
        self.update(page, nonce, |pending| pending.noticed = true);
    }

    /// 编辑器的答复。不是当前页面或不是这一次请求的，直接忽略。
    pub fn result(&self, page: PageId, nonce: &str, ok: bool) {
        self.update(page, nonce, |pending| {
            pending.answer.get_or_insert(ok);
        });
    }

    fn update(&self, page: PageId, nonce: &str, change: impl FnOnce(&mut Pending)) {
        let mut state = self.state.lock();
        if state.editor != Some(page) {
            return;
        }
        if let Some(pending) = state.pending.as_mut().filter(|pending| pending.nonce == nonce) {
            change(pending);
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

    /// 没有编辑器时直接算成功。
    /// 同一时刻只能有一个请求，由调用方排队。不能在窗口线程上调用。
    pub fn save(&self) -> Saved {
        let nonce = workbench_core::js::random_uuid();
        let page = {
            let mut state = self.state.lock();
            let Some(page) = state.editor else { return Saved::Yes };
            state.pending = Some(Pending { nonce: nonce.clone(), noticed: false, answer: None });
            page
        };
        self.page.save(page, &nonce);
        if !self.wait(self.notice, Pending::heard) {
            let choice = self.page.silent(page);
            let mut state = self.state.lock();
            // 提示打开时页面又有了反应，按正常保存处理。
            let recovered = state.editor == Some(page) && state.pending.as_ref().is_some_and(Pending::heard);
            if choice != Silence::Wait && !recovered {
                *state = State::default();
                drop(state);
                if choice == Silence::Reload {
                    self.page.restart();
                    return Saved::No;
                }
                self.page.leave();
                return Saved::Abandoned;
            }
        }
        self.wait(self.timeout, |pending| pending.answer.is_some());
        let ok = self.state.lock().pending.take().and_then(|pending| pending.answer).unwrap_or(false);
        if !ok {
            self.resume();
            return Saved::No;
        }
        Saved::Yes
    }

    /// 等到 `done` 成立，超时返回 false。
    fn wait(&self, limit: Duration, done: impl Fn(&Pending) -> bool) -> bool {
        let deadline = Instant::now() + limit;
        let mut state = self.state.lock();
        loop {
            if state.pending.as_ref().is_some_and(&done) {
                return true;
            }
            if self.answered.wait_until(&mut state, deadline).timed_out() {
                return state.pending.as_ref().is_some_and(&done);
            }
        }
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
        Restart,
        Leave,
    }

    struct Page(mpsc::Sender<Sent>, Box<dyn Fn() -> Silence + Send + Sync>);
    impl EditorPage for Page {
        fn save(&self, page: PageId, nonce: &str) {
            self.0.send(Sent::Save(page, nonce.to_owned())).unwrap();
        }
        fn resume(&self, page: PageId) {
            self.0.send(Sent::Resume(page)).unwrap();
        }
        fn silent(&self, _: PageId) -> Silence {
            self.1()
        }
        fn restart(&self) {
            self.0.send(Sent::Restart).unwrap();
        }
        fn leave(&self) {
            self.0.send(Sent::Leave).unwrap();
        }
    }

    fn handshake(timeout: Duration) -> (Arc<EditorHandshake>, mpsc::Receiver<Sent>) {
        let (send, receive) = mpsc::channel();
        (Arc::new(EditorHandshake::new(Box::new(Page(send, Box::new(|| Silence::Wait))), timeout, timeout)), receive)
    }

    #[test]
    fn a_silent_page_is_left_or_reloaded_as_the_user_chose() {
        for (choice, left) in [(Silence::Leave, Saved::Abandoned), (Silence::Reload, Saved::No)] {
            let (send, sent) = mpsc::channel();
            let editor = EditorHandshake::new(Box::new(Page(send, Box::new(move || choice))), Duration::from_millis(5), SAVE_TIMEOUT);
            editor.ready(7);
            assert_eq!(editor.save(), left);
            assert!(matches!(sent.recv().unwrap(), Sent::Save(..)));
            assert!(matches!((choice, sent.recv().unwrap()), (Silence::Leave, Sent::Leave) | (Silence::Reload, Sent::Restart)));
            assert_eq!(editor.save(), Saved::Yes, "不再等已经放弃的页面");
        }
    }

    #[test]
    fn a_page_that_recovers_behind_the_prompt_is_not_given_up() {
        let (send, sent) = mpsc::channel();
        let (choose, chosen) = mpsc::channel();
        let (ask, asked) = mpsc::channel();
        let chosen = Mutex::new(chosen);
        let prompt = Box::new(move || {
            ask.send(()).unwrap();
            chosen.lock().recv().unwrap()
        });
        let editor = Arc::new(EditorHandshake::new(Box::new(Page(send, prompt)), Duration::from_millis(5), SAVE_TIMEOUT));
        editor.ready(7);
        let (save, nonce) = saving(&editor, &sent);
        asked.recv().unwrap();
        editor.noticed(7, &nonce);
        choose.send(Silence::Leave).unwrap();
        editor.result(7, &nonce, true);
        assert_eq!(save.join().unwrap(), Saved::Yes);
    }

    #[test]
    fn a_page_that_noticed_the_request_gets_the_whole_time() {
        let (send, sent) = mpsc::channel();
        let editor =
            Arc::new(EditorHandshake::new(Box::new(Page(send, Box::new(|| Silence::Leave))), Duration::from_millis(200), SAVE_TIMEOUT));
        editor.ready(7);
        let (save, nonce) = saving(&editor, &sent);
        editor.noticed(7, &nonce);
        std::thread::sleep(Duration::from_millis(300));
        editor.result(7, &nonce, false);
        assert_eq!(save.join().unwrap(), Saved::No);
    }

    /// 在另一个线程发起保存，返回页面收到的编号。
    fn saving(editor: &Arc<EditorHandshake>, sent: &mpsc::Receiver<Sent>) -> (std::thread::JoinHandle<Saved>, String) {
        let asked = Arc::clone(editor);
        let save = std::thread::spawn(move || asked.save());
        let Sent::Save(7, nonce) = sent.recv().unwrap() else { panic!("expected a save request") };
        (save, nonce)
    }

    #[test]
    fn saves_at_once_without_an_editor() {
        assert_eq!(handshake(SAVE_TIMEOUT).0.save(), Saved::Yes);
    }

    #[test]
    fn waits_for_the_answer_of_this_page_and_request() {
        let (editor, sent) = handshake(SAVE_TIMEOUT);
        editor.ready(7);
        let (save, nonce) = saving(&editor, &sent);
        editor.result(8, &nonce, false);
        editor.result(7, "other", false);
        editor.result(7, &nonce, true);
        assert_eq!(save.join().unwrap(), Saved::Yes);
        assert!(sent.try_recv().is_err());
    }

    #[test]
    fn a_refused_save_lets_the_editor_continue() {
        let (editor, sent) = handshake(SAVE_TIMEOUT);
        editor.ready(7);
        let (save, nonce) = saving(&editor, &sent);
        editor.result(7, &nonce, false);
        assert_eq!(save.join().unwrap(), Saved::No);
        assert_eq!(sent.recv().unwrap(), Sent::Resume(7));
    }

    #[test]
    fn a_page_that_goes_away_or_stays_silent_has_not_saved() {
        let (editor, sent) = handshake(SAVE_TIMEOUT);
        editor.ready(7);
        let (save, _) = saving(&editor, &sent);
        editor.forget(8);
        editor.forget(7);
        assert_eq!(save.join().unwrap(), Saved::No);
        assert_eq!(editor.save(), Saved::Yes);

        let (editor, _sent) = handshake(Duration::from_millis(20));
        editor.ready(7);
        assert_eq!(editor.save(), Saved::No);
    }
}
