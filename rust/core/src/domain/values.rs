use crate::error::{AppError, Result};
use crate::js::{Object, Value};

pub use crate::http::MAX_RECORD_JSON_BYTES;

/// 取出对象，不是对象时以 `message` 拒绝。
pub fn read_record<'a>(value: &'a Value, message: &'static str) -> Result<&'a Object> {
    value.as_object().ok_or_else(|| AppError::validation(message))
}

/// `/[\u0000-\u001F\u007F-\u009F]/`
pub fn has_control_character(text: &str) -> bool {
    text.chars().any(char::is_control)
}

/// 取值固定的文字。生成枚举、`as_str`、`parse`、`ALL`，并能直接写进 JSON 和 SQL 参数。
#[macro_export]
macro_rules! text_enum {
    ($(#[$meta:meta])* $name:ident { $($variant:ident = $text:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum $name { $($variant),+ }

        impl $name {
            pub const ALL: &'static [Self] = &[$(Self::$variant),+];

            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }

            pub fn parse(text: &str) -> Option<Self> {
                match text { $($text => Some(Self::$variant),)+ _ => None }
            }
        }

        impl ::serde::Serialize for $name {
            fn serialize<S: ::serde::Serializer>(&self, out: S) -> ::std::result::Result<S::Ok, S::Error> {
                out.serialize_str(self.as_str())
            }
        }

        impl $crate::dal::db::Bind for $name {
            fn bind(&self) -> ::rusqlite::types::Value {
                self.as_str().bind()
            }
        }
    };
}
