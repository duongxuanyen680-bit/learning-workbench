use crate::js::{Object, Value};
use serde::Serialize;

/// 页面读到的一块内容。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageBlock {
    pub id: String,
    pub parent_block_id: Option<String>,
    pub sort_key: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub props: Object,
    pub content: Value,
    pub version: i64,
    pub updated_at: String,
}

/// 拆出存下来的属性和正文。早期的块只存了正文。
pub fn read_block_content(value: Value) -> (Object, Value) {
    match value {
        Value::Object(mut body) if body.has("content") && body.get("props").is_some_and(|props| props.as_object().is_some()) => {
            match (body.remove("props"), body.remove("content")) {
                (Some(Value::Object(props)), Some(content)) => (props, content),
                _ => (Object::new(), Value::Null),
            }
        }
        value => (Object::new(), value),
    }
}
