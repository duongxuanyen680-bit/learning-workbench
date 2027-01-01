use crate::error::{AppError, Result, invalid};
use crate::js;

const TAIPEI_OFFSET_MS: i64 = 8 * 60 * 60 * 1000;
pub const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// 该日 UTC 零点。格式不对或日历上不存在时为 None。
fn calendar_date_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    let shaped =
        bytes.len() == 10 && bytes.iter().enumerate().all(|(at, b)| if at == 4 || at == 7 { *b == b'-' } else { b.is_ascii_digit() });
    if !shaped {
        return None;
    }
    let part = |range: std::ops::Range<usize>| text.get(range)?.parse::<i64>().ok();
    let (year, month, day) = (part(0..4)?, part(5..7)?, part(8..10)?);
    // Date.UTC 把 0 到 99 年当作 1900 到 1999 年，核对年份时不相等，因此拒绝。
    if year < 100 || !(1..=12).contains(&month) || day < 1 {
        return None;
    }
    let (y, m) = if month > 2 { (year, month - 3) } else { (year - 1, month + 9) };
    let doy = (153 * m + 2) / 5 + day - 1;
    let days = y.div_euclid(400) * 146_097 + y.rem_euclid(400) * 365 + y.rem_euclid(400) / 4 - y.rem_euclid(400) / 100 + doy - 719_468;
    let ms = days * DAY_MS;
    (js::utc_day(ms) == text).then_some(ms)
}

pub fn is_calendar_date(text: &str) -> bool {
    calendar_date_ms(text).is_some()
}

fn utc_midnight(day: &str) -> Result<i64> {
    calendar_date_ms(day).ok_or_else(|| AppError::validation("Invalid date"))
}

/// 台北自然日，格式 YYYY-MM-DD。
pub fn today_taipei(now_ms: i64) -> Result<String> {
    let day = js::utc_day(now_ms.saturating_add(TAIPEI_OFFSET_MS));
    if day.len() == 10 { Ok(day) } else { invalid("Invalid clock") }
}

pub fn add_taipei_days(day: &str, days: i64) -> Result<String> {
    Ok(js::utc_day(utc_midnight(day)? + days * DAY_MS))
}

/// 自然日序号，相邻两天差 1。
pub fn day_number(day: &str) -> Result<i64> {
    Ok(utc_midnight(day)?.div_euclid(DAY_MS))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_dates() {
        for day in ["2024-02-29", "2026-12-31", "0100-01-01", "9999-12-31"] {
            assert!(is_calendar_date(day), "{day}");
        }
        for day in ["2026-02-29", "2026-02-30", "2026-13-01", "2026-00-10", "2026-1-01", "0099-01-01", "2026-01-01 ", "２026-01-0"] {
            assert!(!is_calendar_date(day), "{day}");
        }
        assert_eq!(day_number("1970-01-02").ok(), Some(1));
        assert_eq!(add_taipei_days("2026-12-31", 1).ok().as_deref(), Some("2027-01-01"));
    }

    #[test]
    fn taipei_day_turns_at_16_utc() {
        assert_eq!(today_taipei(16 * 3_600_000 - 1).ok().as_deref(), Some("1970-01-01"));
        assert_eq!(today_taipei(16 * 3_600_000).ok().as_deref(), Some("1970-01-02"));
    }
}
