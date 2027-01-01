//! 工作台页面和展台网页的地址。
//!
//! Windows 的浏览器组件不认识自定义协议，窗口库把 `协议://主机/` 换成 `https://协议.主机/`。
//! 主机名都落在 `.localhost` 下，即使没有被拦下也不会离开本机。

/// 笔记里保存的工作台链接一直用这个来源，和旧版一致。
pub const SHARED_ORIGIN: &str = "workbench://app";
pub const WORKBENCH: &str = "workbench";
pub const LOCAL_HTML: &str = "local-html";

#[cfg(windows)]
mod platform {
    pub const ENTRY: &str = "workbench://app.localhost/";
    pub const RECOVERY_ENTRY: &str = "workbench://app.localhost/#/recovery";
    pub const ORIGIN: &str = "https://workbench.app.localhost";
    pub const STAND: (&str, &str) = ("https://local-html.", ".stand.localhost/");
    /// 子框只能停在展台网页上，跳不到外网。
    pub const FRAME_POLICY: &str = "frame-src https://*.stand.localhost";
}

#[cfg(not(windows))]
mod platform {
    pub const ENTRY: &str = "workbench://app/";
    pub const RECOVERY_ENTRY: &str = "workbench://app/#/recovery";
    pub const ORIGIN: &str = "workbench://app";
    pub const STAND: (&str, &str) = ("local-html://", "/");
    pub const FRAME_POLICY: &str = "frame-src local-html:";
}

pub use platform::{ENTRY, FRAME_POLICY, ORIGIN, RECOVERY_ENTRY, STAND};

/// 地址属于工作台自己的页面时，返回来源之后的部分。
pub fn in_workbench<'a>(url: &'a str, origin: &str) -> Option<&'a str> {
    let rest = url.strip_prefix(origin)?;
    (rest.is_empty() || rest.starts_with(['/', '?', '#'])).then_some(rest)
}

/// 展台网页的登记编号。
pub fn stand_id(url: &str) -> Option<&str> {
    let (start, end) = STAND;
    let rest = url.strip_prefix(start)?;
    let id = match rest.find(end) {
        Some(at) => &rest[..at],
        None => rest.strip_suffix(end.trim_end_matches('/'))?,
    };
    (!id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')).then_some(id)
}

/// 自定义协议请求里的主机名换回登记编号。
pub fn stand_host(host: &str) -> &str {
    STAND.1.strip_suffix('/').filter(|end| !end.is_empty()).and_then(|end| host.strip_suffix(end)).unwrap_or(host)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_origin_is_the_workbench() {
        assert_eq!(in_workbench("workbench://app/#/page/1", SHARED_ORIGIN), Some("/#/page/1"));
        assert_eq!(in_workbench("workbench://app", SHARED_ORIGIN), Some(""));
        assert_eq!(in_workbench("workbench://app.evil/", SHARED_ORIGIN), None);
        assert_eq!(in_workbench("https://example.com/workbench://app/", SHARED_ORIGIN), None);
    }

    #[test]
    fn reads_the_entry_of_a_stand_page() {
        let url = format!("{}0a-1{}index.html", STAND.0, STAND.1);
        assert_eq!(stand_id(&url), Some("0a-1"));
        assert_eq!(stand_id("https://example.com/"), None);
        assert_eq!(stand_id("about:blank"), None);
    }
}
