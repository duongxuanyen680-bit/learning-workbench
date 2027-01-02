//! 与 JavaScript 结果一致的小工具：数字文字、字符串长度与比较、去空白、解码、时间。
//! 旧数据和网页都按这些规则写出，换一种写法就会读出不同的结果。

mod json;
mod time;

pub use json::{Object, Value, parse_json, to_json, to_json_pretty};
pub use time::{date_parse, iso_time, now_ms, utc_day};

use std::cmp::Ordering;

pub const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// `String(number)`：1 而不是 1.0，-0 写成 0，很大或很小时用指数。
pub fn number_to_string(value: f64) -> String {
    ryu_js::Buffer::new().format(value).to_owned()
}

/// `Math.round`：一半时朝正无穷。
pub fn math_round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 { floor + 1.0 } else { floor }
}

/// `Number.isSafeInteger`，成立时返回整数。
pub fn safe_integer(value: f64) -> Option<i64> {
    (value.is_finite() && value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER).then_some(value as i64)
}

/// `string.length`：UTF-16 单元数。
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `string.slice(start, end)`，位置按 UTF-16 单元计。切开的代理对变成 U+FFFD。
pub fn utf16_slice(text: &str, start: usize, end: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().skip(start).take(end.saturating_sub(start)).collect();
    String::from_utf16_lossy(&units)
}

/// `Array.from(string).length`：码点数。
pub fn code_points(text: &str) -> usize {
    text.chars().count()
}

/// `left < right` 的比较，按 UTF-16 单元。只有增补平面字符与 U+E000 以上的字符比较时才和 UTF-8 次序不同。
pub fn compare(left: &str, right: &str) -> Ordering {
    if left.is_ascii() && right.is_ascii() { left.cmp(right) } else { left.encode_utf16().cmp(right.encode_utf16()) }
}

/// 正则 `\s` 和 `trim()` 认的空白。
pub fn is_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `string.trim()`
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// `new TextDecoder().decode(bytes)`：去掉开头的 BOM，无效字节换成 U+FFFD。
pub fn decode_utf8(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)).into_owned()
}

/// `encodeURIComponent`
pub fn encode_uri_component(text: &str) -> String {
    const KEEP: percent_encoding::AsciiSet = percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    percent_encoding::utf8_percent_encode(text, &KEEP).to_string()
}

/// `decodeURIComponent`，格式不对时返回 None。
pub fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut index = 0;
    while let Some(&byte) = bytes.get(index) {
        if byte == b'%' {
            let hex = bytes.get(index + 1..index + 3)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            index += 3;
        } else {
            index += 1;
        }
    }
    percent_encoding::percent_decode_str(text).decode_utf8().ok().map(|decoded| decoded.into_owned())
}

/// `crypto.randomUUID()`
pub fn random_uuid() -> String {
    uuid::Uuid::new_v4().hyphenated().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_print_like_javascript() {
        for (value, text) in
            [(1.0, "1"), (-0.0, "0"), (0.1 + 0.2, "0.30000000000000004"), (1e21, "1e+21"), (1e-7, "1e-7"), (123_456_789.5, "123456789.5")]
        {
            assert_eq!(number_to_string(value), text);
        }
    }

    #[test]
    fn rounding_goes_up_at_half() {
        assert_eq!(math_round(2.5), 3.0);
        assert_eq!(math_round(-2.5), -2.0);
        assert_eq!(math_round(0.499_999_999_999_999_94), 0.0);
    }

    #[test]
    fn strings_count_utf16_units() {
        assert_eq!(utf16_len("a😀"), 3);
        assert_eq!(utf16_slice("a😀b", 0, 2), "a\u{fffd}");
        assert_eq!(compare("😀", "\u{e000}"), Ordering::Less);
        assert_eq!(trim("\u{feff} x\u{85}"), "x\u{85}");
    }

    #[test]
    fn uri_components() {
        assert_eq!(encode_uri_component("a b(中)'"), "a%20b(%E4%B8%AD)'");
        assert_eq!(decode_uri_component("%E4%B8%AD").as_deref(), Some("中"));
        assert_eq!(decode_uri_component("%"), None);
        assert_eq!(decode_uri_component("%ff"), None);
    }
}
