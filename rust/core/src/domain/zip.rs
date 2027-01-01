//! 不压缩的 zip。

use crate::error::{AppError, Result};

#[expect(clippy::indexing_slicing, reason = "下标小于 256")]
const CRC_TABLE: [u32; 256] = {
    let mut table = [0; 256];
    let mut index = 0;
    while index < 256 {
        let mut value = index as u32;
        let mut bit = 0;
        while bit < 8 {
            value = if value & 1 == 1 { 0xedb8_8320 ^ (value >> 1) } else { value >> 1 };
            bit += 1;
        }
        table[index] = value;
        index += 1;
    }
    table
};

/// 压缩包里一段路径能用的名字：只留字母、数字和 `._-`，不能跳出目录，最长 80。
pub fn zip_safe_segment(name: &str) -> String {
    let mut out = String::new();
    for c in name.replace("../", "_").replace("..\\", "_").chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
            out.push(c);
        } else {
            // 一个 UTF-16 码元换一个下划线。
            out.extend(std::iter::repeat_n('_', c.len_utf16()));
        }
    }
    while out.contains("..") {
        out = out.replace("..", "_");
    }
    out.truncate(80);
    if out.is_empty() { "_".to_owned() } else { out }
}

#[expect(clippy::indexing_slicing, reason = "下标是一个字节")]
fn crc32(data: &[u8]) -> u32 {
    !data.iter().fold(u32::MAX, |crc, &byte| CRC_TABLE[usize::from(crc as u8 ^ byte)] ^ (crc >> 8))
}

fn too_large<T>(_: T) -> AppError {
    AppError::internal("Zip entry is too large")
}

fn put(out: &mut Vec<u8>, short: &[u16], long: &[u32]) {
    out.extend(short.iter().flat_map(|value| value.to_le_bytes()));
    out.extend(long.iter().flat_map(|value| value.to_le_bytes()));
}

/// 按给定顺序打包。文件名按 UTF-8 记录，时间字段全是 0。
pub fn store_zip(entries: &[(String, Vec<u8>)]) -> Result<Vec<u8>> {
    let size: usize = entries.iter().map(|(name, data)| 30 + 46 + 2 * name.len() + data.len()).sum();
    let mut out = Vec::with_capacity(size + 22);
    let mut central = Vec::new();
    for (name, data) in entries {
        let offset = u32::try_from(out.len()).map_err(too_large)?;
        let name_len = u16::try_from(name.len()).map_err(too_large)?;
        let len = u32::try_from(data.len()).map_err(too_large)?;
        let crc = crc32(data);
        put(&mut out, &[], &[0x0403_4b50]);
        put(&mut out, &[20, 0x0800, 0, 0, 0], &[crc, len, len]);
        put(&mut out, &[name_len, 0], &[]);
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);
        put(&mut central, &[], &[0x0201_4b50]);
        put(&mut central, &[20, 20, 0x0800, 0, 0, 0], &[crc, len, len]);
        put(&mut central, &[name_len, 0, 0, 0, 0], &[0, offset]);
        central.extend_from_slice(name.as_bytes());
    }
    let count = u16::try_from(entries.len()).map_err(too_large)?;
    let central_len = u32::try_from(central.len()).map_err(too_large)?;
    let central_at = u32::try_from(out.len()).map_err(too_large)?;
    out.append(&mut central);
    put(&mut out, &[], &[0x0605_4b50]);
    put(&mut out, &[0, 0, count, count], &[central_len, central_at]);
    put(&mut out, &[0], &[]);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js::{self, Value};

    fn cases(group: &str) -> Vec<Value> {
        let all = js::parse_json(include_str!("zip_cases.json")).unwrap();
        all.get(group).and_then(Value::as_array).unwrap().to_vec()
    }

    fn text<'a>(case: &'a Value, key: &str) -> &'a str {
        case.get(key).and_then(Value::as_str).unwrap()
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn unhex(text: &str) -> Vec<u8> {
        (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap()).collect()
    }

    #[test]
    fn segments_match() {
        for case in cases("segments") {
            assert_eq!(zip_safe_segment(text(&case, "name")), text(&case, "safe"), "{case:?}");
        }
    }

    #[test]
    fn archives_are_byte_identical() {
        for case in cases("archives") {
            let entries: Vec<(String, Vec<u8>)> = case
                .get("entries")
                .and_then(Value::as_array)
                .unwrap()
                .iter()
                .map(|entry| (text(entry, "name").to_owned(), unhex(text(entry, "data"))))
                .collect();
            assert_eq!(hex(&store_zip(&entries).unwrap()), text(&case, "zip"));
        }
    }
}
