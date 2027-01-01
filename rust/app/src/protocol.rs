//! 页面发来的请求：网页文件、接口、桌面调用和展台网页。全部在进程内处理，不监听端口。

use crate::address::{FRAME_POLICY, LOCAL_HTML, ORIGIN, stand_host, stand_id};
use crate::shell::Host;
use parking_lot::Mutex;
use std::borrow::Cow;
use std::io::{Cursor, Read};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, mpsc};
use workbench_core::http::{Body, Request, Response};
use workbench_core::js::{self, Object, Value};
use wry::RequestAsyncResponder;

const WORKERS: usize = 4;
/// 接口只看路径，主机名固定。
const LOCAL: &str = "http://127.0.0.1";
const CALLS: &str = "/desktop-bridge/";
/// 展台脚本报告被拦下的请求。
const BLOCKED: &str = "/.workbench-blocked";
const MAX_CALL_BYTES: usize = 1024 * 1024;
const MAX_BLOCKED_BYTES: usize = 8 * 1024;

type Job = Box<dyn FnOnce() + Send>;
type Incoming = http::Request<Vec<u8>>;

/// 接口和文件请求共用几个线程。会等待用户或排队的操作各用各的线程，
/// 否则换工作区时它们占满线程，编辑器的保存请求就进不来。
pub struct Workers(mpsc::Sender<Job>);

impl Workers {
    pub fn start() -> std::io::Result<Self> {
        let (send, receive) = mpsc::channel::<Job>();
        let receive = Arc::new(Mutex::new(receive));
        for index in 0..WORKERS {
            let receive = Arc::clone(&receive);
            std::thread::Builder::new().name(format!("request-{index}")).spawn(move || {
                loop {
                    let Ok(job) = ({ receive.lock().recv() }) else { break };
                    job();
                }
            })?;
        }
        Ok(Self(send))
    }

    fn run(&self, waits: bool, job: Job) {
        if waits {
            std::thread::spawn(job);
        } else {
            // 只有全部线程都结束才会发送失败，这时程序已经在退出。
            let _ = self.0.send(job);
        }
    }
}

fn is_under(path: &str, root: &str) -> bool {
    path.strip_prefix(root).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

fn forbidden() -> Response {
    Response::error(403, "FORBIDDEN", "Forbidden origin")
}

/// 接口只回答工作台自己的页面。展台网页的请求带着它自己的来源或引用地址。
fn from_workbench(headers: &http::HeaderMap) -> bool {
    let text = |name| headers.get(name).and_then(|value: &http::HeaderValue| value.to_str().ok()).unwrap_or_default();
    let origin = text("origin");
    (origin.is_empty() || origin == ORIGIN) && stand_id(text("referer")).is_none()
}

fn convert(request: Incoming, origin: &str) -> workbench_core::Result<Request<'static>> {
    let (parts, body) = request.into_parts();
    let target = parts.uri.path_and_query().map_or("/", |target| target.as_str());
    let url = format!("{origin}{target}");
    let headers = parts.headers.iter().map(|(name, value)| (name.to_string(), String::from_utf8_lossy(value.as_bytes()).into_owned()));
    Request::new(parts.method.as_str(), &url, headers.collect(), Box::new(Cursor::new(body)))
}

fn respond(responder: RequestAsyncResponder, response: Response) {
    let mut status = response.status;
    let body = match response.body {
        Body::Empty => Vec::new(),
        Body::Bytes(bytes) => bytes,
        Body::File { mut file, len } => {
            let mut bytes = Vec::with_capacity(usize::try_from(len).unwrap_or_default());
            if file.read_to_end(&mut bytes).is_err() {
                status = 500;
                bytes.clear();
            }
            bytes
        }
    };
    let mut headers = http::HeaderMap::new();
    for (name, value) in &response.headers {
        if let (Ok(name), Ok(value)) = (http::HeaderName::try_from(*name), http::HeaderValue::try_from(value.as_ref())) {
            headers.append(name, value);
        }
    }
    let mut out = http::Response::new(Cow::Owned(body));
    *out.status_mut() = http::StatusCode::from_u16(status).unwrap_or(http::StatusCode::INTERNAL_SERVER_ERROR);
    *out.headers_mut() = headers;
    responder.respond(out);
}

fn handle(request: Incoming, origin: &str, run: impl FnOnce(&mut Request) -> Response) -> Response {
    let answer = catch_unwind(AssertUnwindSafe(|| convert(request, origin).map_or_else(Response::from, |mut request| run(&mut request))));
    answer.unwrap_or_else(|_| Response::error(500, "INTERNAL", "Internal Server Error"))
}

fn call(host: &dyn Host, token: Option<&str>, request: &mut Request) -> Response {
    let Some(page) = token.and_then(|token| host.page_of(token)) else { return forbidden() };
    let name = request.path().trim_start_matches(CALLS).to_owned();
    let args = match request.json_within(MAX_CALL_BYTES, "Call is too large", "Call must be JSON") {
        Ok(Value::Array(args)) => args,
        Ok(_) => return Response::error(400, "VALIDATION", "Call must be a list"),
        Err(error) => return error.into(),
    };
    match host.call(page, &name, &args) {
        Ok(value) => Response::new(200, "application/json", format!("{{\"value\":{value}}}")),
        Err(message) => Response::json_with(500, &Object::from_iter([("error", message)])),
    }
}

/// `workbench://app/...`
pub fn workbench(host: &Arc<dyn Host>, workers: &Workers, request: Incoming, responder: RequestAsyncResponder) {
    let path = request.uri().path().to_owned();
    let host = Arc::clone(host);
    if (path.starts_with(CALLS) || is_under(&path, "/api")) && !from_workbench(request.headers()) {
        return respond(responder, forbidden());
    }
    if path.starts_with(CALLS) {
        let token = request.headers().get("x-workbench-bridge").and_then(|value| value.to_str().ok()).map(str::to_owned);
        return workers
            .run(true, Box::new(move || respond(responder, handle(request, LOCAL, |request| call(&*host, token.as_deref(), request)))));
    }
    if !is_under(&path, "/api") {
        return workers.run(
            false,
            Box::new(move || {
                respond(responder, handle(request, LOCAL, |request| host.api(request)).header("content-security-policy", FRAME_POLICY));
            }),
        );
    }
    let queued = is_under(&path, "/api/desktop") || is_under(&path, "/api/kaoyan");
    workers.run(
        queued,
        Box::new(move || {
            respond(responder, handle(request, LOCAL, |request| if queued { host.desktop_api(request) } else { host.api(request) }));
        }),
    );
}

/// 展台网页只能读自己这一份。页面脚本没拦住的跳转，带着另一个展台的引用地址到这里。
fn from_other_stand(headers: &http::HeaderMap, id: &str) -> bool {
    let referer = headers.get("referer").and_then(|value| value.to_str().ok()).unwrap_or_default();
    stand_id(referer).is_some_and(|from| !from.eq_ignore_ascii_case(id))
}

/// `local-html://<登记编号>/...`
pub fn local_html(host: &Arc<dyn Host>, workers: &Workers, request: Incoming, responder: RequestAsyncResponder) {
    let id = request.uri().host().map(|name| stand_host(name).to_ascii_lowercase()).unwrap_or_default();
    if from_other_stand(request.headers(), &id) {
        return respond(responder, forbidden());
    }
    let host = Arc::clone(host);
    workers.run(
        false,
        Box::new(move || {
            let response = if request.uri().path() == BLOCKED {
                let target = js::decode_utf8(request.body().get(..MAX_BLOCKED_BYTES).unwrap_or(request.body()));
                host.stand_blocked(&id, &target);
                Response { status: 204, headers: Vec::new(), body: Body::Empty }
            } else {
                handle(request, &format!("{LOCAL_HTML}://{id}"), |request| host.stand(&id, request))
            };
            respond(responder, response);
        }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&'static str, &str)]) -> http::HeaderMap {
        pairs.iter().map(|(name, value)| (http::HeaderName::from_static(name), value.parse().unwrap())).collect()
    }

    #[test]
    fn the_api_answers_only_the_workbench() {
        let stand = format!("{}a1{}x.html", crate::address::STAND.0, crate::address::STAND.1);
        assert!(from_workbench(&headers(&[])));
        assert!(from_workbench(&headers(&[("origin", ORIGIN), ("referer", crate::address::ENTRY)])));
        assert!(!from_workbench(&headers(&[("origin", "null")])));
        assert!(!from_workbench(&headers(&[("origin", "https://example.com")])));
        assert!(!from_workbench(&headers(&[("referer", &stand)])));
    }

    #[test]
    fn a_stand_cannot_open_another_one() {
        let stand = |id: &str| format!("{}{id}{}x.html", crate::address::STAND.0, crate::address::STAND.1);
        assert!(!from_other_stand(&headers(&[]), "a1"));
        assert!(!from_other_stand(&headers(&[("referer", crate::address::ENTRY)]), "a1"));
        assert!(!from_other_stand(&headers(&[("referer", &stand("A1"))]), "a1"));
        assert!(from_other_stand(&headers(&[("referer", &stand("b2"))]), "a1"));
    }

    #[test]
    fn path_prefixes_match_whole_segments() {
        assert!(is_under("/api", "/api") && is_under("/api/pages", "/api"));
        assert!(!is_under("/apis", "/api"));
    }
}
