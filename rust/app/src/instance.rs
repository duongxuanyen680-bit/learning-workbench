//! 同一个用户数据目录只运行一份程序。再次启动时唤回已有的窗口，然后自己退出。

use interprocess::local_socket::prelude::*;
use interprocess::local_socket::{GenericNamespaced, Listener, ListenerOptions, Name, Stream};
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};
use workbench_core::dal::sha256_hex;
use workbench_core::runtime::paths::compare_key;

const SHOWN: u8 = b'1';
const CLOSING: u8 = b'0';
const RETRY: Duration = Duration::from_millis(200);
/// 旧的一份要先存完编辑内容、关好数据库才会让出位置。
const MAX_WAIT: Duration = Duration::from_secs(90);

pub enum Instance {
    First(Listener),
    /// 已有一份在运行，窗口已经唤回。
    Already,
}

fn name(user_data_dir: &Path) -> io::Result<Name<'static>> {
    let key = sha256_hex(&compare_key(user_data_dir).to_string_lossy());
    format!("learning-workbench-instance-{key}").to_ns_name::<GenericNamespaced>()
}

fn ask(user_data_dir: &Path) -> io::Result<u8> {
    let mut answer = [0];
    Stream::connect(name(user_data_dir)?)?.read_exact(&mut answer)?;
    let [answer] = answer;
    Ok(answer)
}

/// 已有的一份正在退出时，等它结束后接着启动。
pub fn claim(user_data_dir: &Path) -> io::Result<Instance> {
    let started = Instant::now();
    loop {
        let taken = match ListenerOptions::new().name(name(user_data_dir)?).create_sync() {
            Ok(listener) => return Ok(Instance::First(listener)),
            Err(error) => error,
        };
        if matches!(ask(user_data_dir), Ok(SHOWN)) {
            return Ok(Instance::Already);
        }
        if started.elapsed() > MAX_WAIT {
            return Err(taken);
        }
        std::thread::sleep(RETRY);
    }
}

/// 在专用线程上回答后来启动的程序。`reveal` 返回 false 表示正在退出。
pub fn serve(listener: &Listener, reveal: impl Fn() -> bool) {
    for stream in listener.incoming() {
        match stream {
            // 对方可能已经退出，不需要知道结果。
            Ok(mut stream) => {
                let _ = stream.write_all(&[if reveal() { SHOWN } else { CLOSING }]);
            }
            Err(_) => std::thread::sleep(RETRY),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn a_second_start_wakes_the_first() {
        let dir = tempfile::tempdir().unwrap();
        let Ok(Instance::First(listener)) = claim(dir.path()) else { panic!("应该是第一份") };
        let woken = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&woken);
        // 第一次回答“正在退出”，后来者应当再问。
        std::thread::spawn(move || serve(&listener, || count.fetch_add(1, Ordering::SeqCst) > 0));
        assert!(matches!(claim(dir.path()), Ok(Instance::Already)));
        assert_eq!(woken.load(Ordering::SeqCst), 2);
        let other = tempfile::tempdir().unwrap();
        assert!(matches!(claim(other.path()), Ok(Instance::First(_))));
    }
}
