//! 可在任意两项之间插入的排序键。键只含 0-9A-Za-z，按字节比较。

use crate::error::{AppError, Result};
use crate::js;

const DIGITS: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SMALLEST: &str = "A00000000000000000000000000";

fn bad() -> AppError {
    AppError::internal("Invalid sort key")
}

fn digit(byte: u8) -> Result<usize> {
    DIGITS.iter().position(|d| *d == byte).ok_or_else(bad)
}

fn char_at(index: usize) -> Result<char> {
    DIGITS.get(index).map(|b| char::from(*b)).ok_or_else(bad)
}

/// 分成整数部分和小数部分。
fn split(key: &str) -> Result<(&str, &str)> {
    let length = match key.bytes().next() {
        Some(head @ b'a'..=b'z') => usize::from(head - b'a') + 2,
        Some(head @ b'A'..=b'Z') => usize::from(b'Z' - head) + 2,
        _ => return Err(bad()),
    };
    key.split_at_checked(length).ok_or_else(bad)
}

fn check(key: &str) -> Result<(&str, &str)> {
    let parts = split(key)?;
    if key == SMALLEST || parts.1.ends_with('0') { Err(bad()) } else { Ok(parts) }
}

pub fn is_sort_key(key: &str) -> bool {
    (1..=256).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric()) && check(key).is_ok()
}

fn midpoint(left: &str, right: Option<&str>) -> Result<String> {
    if left.ends_with('0') || right.is_some_and(|right| left >= right || right.ends_with('0')) {
        return Err(bad());
    }
    if let Some(right) = right {
        let padded = left.bytes().chain(std::iter::repeat(b'0'));
        let shared = right.bytes().zip(padded).take_while(|(r, l)| r == l).count();
        if shared > 0 {
            let (head, tail) = right.split_at_checked(shared).ok_or_else(bad)?;
            return Ok(format!("{head}{}", midpoint(left.get(shared..).unwrap_or(""), Some(tail))?));
        }
    }
    let low = left.bytes().next().map_or(Ok(0), digit)?;
    let high = right.map_or(Ok(DIGITS.len()), |right| right.bytes().next().ok_or_else(bad).and_then(digit))?;
    if high > low + 1 {
        return Ok(char_at(js::math_round((low + high) as f64 / 2.0) as usize)?.to_string());
    }
    if let Some(first) = right.filter(|right| right.len() > 1).and_then(|right| right.get(..1)) {
        return Ok(first.to_owned());
    }
    Ok(format!("{}{}", char_at(low)?, midpoint(left.get(1..).unwrap_or(""), None)?))
}

/// 整数部分加一或减一，超出范围时为 None。
fn step(key: &str, up: bool) -> Result<Option<String>> {
    let Some((head, rest)) = key.split_at_checked(1) else { return Ok(None) };
    let head = head.bytes().next().ok_or_else(bad)?;
    let last = DIGITS.len() - 1;
    let mut digits = rest.bytes().map(digit).collect::<Result<Vec<_>>>()?;
    let mut carry = true;
    for slot in digits.iter_mut().rev() {
        match (up, *slot) {
            (true, value) if value == last => *slot = 0,
            (false, 0) => *slot = last,
            (_, value) => {
                *slot = if up { value + 1 } else { value - 1 };
                carry = false;
                break;
            }
        }
    }
    let mut next = head;
    if carry {
        next = match (up, head) {
            (true, b'Z') => return Ok(Some("a0".into())),
            (false, b'a') => return Ok(Some("Zz".into())),
            (true, b'z') | (false, b'A') => return Ok(None),
            (true, _) => head + 1,
            (false, _) => head - 1,
        };
        if up && next > b'a' {
            digits.push(0);
        } else if !up && next < b'Z' {
            digits.push(last);
        } else {
            digits.pop();
        }
    }
    let mut out = String::from(char::from(next));
    for value in digits {
        out.push(char_at(value)?);
    }
    Ok(Some(out))
}

/// 排在 `before` 和 `after` 之间的键。None 表示没有这一侧。
pub fn sort_key_between(before: Option<&str>, after: Option<&str>) -> Result<String> {
    let left = before.map(check).transpose()?;
    let right = after.map(check).transpose()?;
    match (left, right) {
        (None, None) => Ok("a0".into()),
        (None, Some((head, tail))) => {
            if head == SMALLEST {
                return Ok(format!("{head}{}", midpoint("", Some(tail))?));
            }
            if !tail.is_empty() {
                return Ok(head.to_owned());
            }
            step(head, false)?.ok_or_else(bad)
        }
        (Some((head, tail)), None) => match step(head, true)? {
            Some(next) => Ok(next),
            None => Ok(format!("{head}{}", midpoint(tail, None)?)),
        },
        (Some((head, tail)), Some((next_head, next_tail))) => {
            if before >= after {
                return Err(bad());
            }
            if head == next_head {
                return Ok(format!("{head}{}", midpoint(tail, Some(next_tail))?));
            }
            match step(head, true)? {
                Some(next) if Some(next.as_str()) < after => Ok(next),
                _ => Ok(format!("{head}{}", midpoint(tail, None)?)),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 期望值取自原 TypeScript 实现的输出。
    #[test]
    fn matches_the_original() {
        for (before, after, expected) in include_str!("sort_key_cases.tsv").lines().map(|line| {
            let mut parts = line.split('\t');
            (parts.next().unwrap(), parts.next().unwrap(), parts.next().unwrap())
        }) {
            let side = |text: &'static str| (text != "-").then_some(text);
            let got = sort_key_between(side(before), side(after)).unwrap_or_else(|_| "!".into());
            assert_eq!(got, expected, "{before} {after}");
        }
    }
}
