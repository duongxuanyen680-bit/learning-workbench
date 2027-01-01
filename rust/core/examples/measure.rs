//! 进程内测量各个接口的耗时，不含 HTTP。`cargo run --release --example measure -- <数据目录>`
//! 数据目录里要有标题以「笔记 75」开头的页面和名为「错题库」的整页表格，会被改动，请用副本。

use std::error::Error;
use std::io::{Cursor, Read};
use std::path::Path;
use std::time::{Duration, Instant};
use workbench_core::dal::{User, db::Db};
use workbench_core::domain::ids::DEFAULT_USER_ID;
use workbench_core::http::{Body, Request};
use workbench_core::js::{self, Value};
use workbench_core::runtime::{assets::Assets, data_files, object_store::ObjectStore};

type Outcome<T> = Result<T, Box<dyn Error>>;

struct Backend {
    db: Db,
    objects: ObjectStore,
    assets: Assets,
}

impl Backend {
    fn call(&self, method: &str, target: &str, body: &str) -> Outcome<Vec<u8>> {
        let mut request = Request::new(method, target, Vec::new(), Box::new(Cursor::new(body.as_bytes())))?;
        let user = User { db: &self.db, objects: &self.objects, id: DEFAULT_USER_ID, now: js::now_ms() };
        let response = workbench_core::api::handle(&mut request, &user, &self.assets);
        let status = response.status;
        let bytes = match response.body {
            Body::Empty => Vec::new(),
            Body::Bytes(bytes) => bytes,
            Body::File { mut file, .. } => {
                let mut bytes = Vec::new();
                file.read_to_end(&mut bytes)?;
                bytes
            }
        };
        if status >= 400 {
            return Err(format!("{method} {target} {status} {}", String::from_utf8_lossy(&bytes)).into());
        }
        Ok(bytes)
    }

    fn json(&self, method: &str, target: &str, body: &str) -> Outcome<Value> {
        js::parse_json(&String::from_utf8(self.call(method, target, body)?)?).ok_or_else(|| "响应不是 JSON".into())
    }

    /// 逐页读完一个列表。
    fn all(&self, target: &str, key: &str) -> Outcome<Vec<Value>> {
        let mut items = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let page = match &cursor {
                Some(cursor) => self.json("GET", &format!("{target}?cursor={cursor}"), "")?,
                None => self.json("GET", target, "")?,
            };
            items.extend(page.get(key).and_then(Value::as_array).unwrap_or_default().iter().cloned());
            cursor = page.get("nextCursor").and_then(Value::as_str).map(str::to_owned);
            if cursor.is_none() {
                return Ok(items);
            }
        }
    }
}

fn text(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

fn measure(name: &str, mut run: impl FnMut() -> Outcome<()>) -> Outcome<()> {
    for _ in 0..15 {
        run()?;
    }
    let mut times = Vec::new();
    let started = Instant::now();
    while times.len() < 15 || (times.len() < 2000 && started.elapsed() < Duration::from_secs(2)) {
        let start = Instant::now();
        run()?;
        times.push(start.elapsed().as_secs_f64() * 1e6);
    }
    times.sort_by(f64::total_cmp);
    let at = |share: f64| times.get((times.len() as f64 * share) as usize).copied().unwrap_or_default();
    println!("{name}\t{:.1}\t{:.1}\t{}", at(0.5), at(0.95), times.len());
    Ok(())
}

fn main() -> Outcome<()> {
    let data = std::env::args().nth(1).ok_or("缺少数据目录")?;
    let data = Path::new(&data);
    let backend = Backend {
        db: Db::open(&data.join(data_files::DATABASE_FILE))?,
        objects: ObjectStore::new(&data.join(data_files::ATTACHMENTS_DIR))?,
        assets: Assets::new(data.to_owned()),
    };
    let pages = backend.all("/api/pages", "pages")?;
    let note = pages.iter().find(|page| text(page, "title").starts_with("笔记 75")).map(|page| text(page, "id")).ok_or("没有笔记 75")?;
    let library = pages.iter().find(|page| text(page, "title") == "错题库").map(|page| text(page, "id")).ok_or("没有错题库")?;
    let table = text(&backend.json("GET", &format!("/api/pages/{library}/database"), "")?, "id");
    let blocks = format!("/api/pages/{note}/blocks");
    let block = backend.all(&blocks, "blocks")?.get(3).cloned().ok_or("正文太短")?;
    let mut version = block.get("version").and_then(Value::as_f64).unwrap_or_default();
    let row = text(backend.all(&format!("/api/databases/{table}/rows"), "rows")?.first().ok_or("表是空的")?, "id");
    let detail = backend.json("GET", &format!("/api/databases/{table}"), "")?;
    let columns = detail.get("properties").and_then(Value::as_array).unwrap_or_default();
    let score = columns.iter().find(|column| text(column, "name") == "分数").map(|column| text(column, "id")).ok_or("没有分数列")?;
    let mut count = 0;

    println!("操作\tp50 µs\tp95 µs\t次数");
    let get = |target: String| backend.call("GET", &target, "").map(drop);
    measure("空请求", || get("/api/me".into()))?;
    measure("全部页面列表", || backend.all("/api/pages", "pages").map(drop))?;
    measure("打开一篇笔记 50 块", || backend.all(&blocks, "blocks").map(drop))?;
    measure("保存一段正文", || {
        count += 1;
        let body = format!(
            r#"{{"deletes":[],"upserts":[{{"id":"{}","parentBlockId":null,"sortKey":"{}","type":"paragraph","props":{{}},"content":[{{"type":"text","text":"改 {count}","styles":{{}}}}],"baseVersion":{version}}}]}}"#,
            text(&block, "id"),
            text(&block, "sortKey"),
        );
        let saved = backend.json("PUT", &blocks, &body)?;
        version = saved.get("blocks").and_then(|blocks| blocks.as_array()?.first()?.get("version")?.as_f64()).ok_or("没有返回版本")?;
        Ok(())
    })?;
    measure("全文搜索 2 字", || get(format!("/api/search?q={}", js::encode_uri_component("位错"))))?;
    measure("全文搜索 4 字", || get(format!("/api/search?q={}", js::encode_uri_component("中值定理"))))?;
    measure("数据库读 2000 行", || backend.all(&format!("/api/databases/{table}/rows"), "rows").map(drop))?;
    measure("改一格后重读 2000 行", || {
        count += 1;
        let body = format!(r#"{{"propertyId":"{score}","value":{}}}"#, count % 150);
        backend.call("PUT", &format!("/api/databases/{table}/rows/{row}/cells"), &body)?;
        backend.all(&format!("/api/databases/{table}/rows"), "rows").map(drop)
    })?;
    measure("导出一篇 Markdown", || get(format!("/api/pages/{note}/markdown")))?;
    Ok(())
}
