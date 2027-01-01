//! 公式里能用的函数。名字和参数个数写在 `Function::lookup`，算法写在 `call`。

use crate::domain::dates::{day_number, is_calendar_date};
use crate::domain::formula::{Scope, eval};
use crate::domain::formula_syntax::Ast;
use crate::domain::formula_values::{DIVIDE_ERROR, TYPE_ERROR, Value};
use crate::js;
use std::borrow::Cow;
use std::ops::{Range, RangeInclusive};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Function {
    Abs,
    Round,
    Min,
    Max,
    Mod,
    If,
    And,
    Or,
    Not,
    Empty,
    Concat,
    Length,
    Slice,
    Contains,
    Replace,
    Lower,
    Upper,
    Now,
    DateAdd,
    DateBetween,
    FormatDate,
    Year,
    Month,
    Day,
    Prop,
}

impl Function {
    pub fn lookup(name: &str) -> Option<(Self, RangeInclusive<usize>)> {
        Some(match name {
            "abs" => (Self::Abs, 1..=1),
            "round" => (Self::Round, 1..=1),
            "min" => (Self::Min, 2..=64),
            "max" => (Self::Max, 2..=64),
            "mod" => (Self::Mod, 2..=2),
            "if" => (Self::If, 3..=3),
            "and" => (Self::And, 2..=64),
            "or" => (Self::Or, 2..=64),
            "not" => (Self::Not, 1..=1),
            "empty" => (Self::Empty, 1..=1),
            "concat" => (Self::Concat, 1..=64),
            "length" => (Self::Length, 1..=1),
            "slice" => (Self::Slice, 3..=3),
            "contains" => (Self::Contains, 2..=2),
            "replace" => (Self::Replace, 3..=3),
            "lower" => (Self::Lower, 1..=1),
            "upper" => (Self::Upper, 1..=1),
            "now" => (Self::Now, 0..=0),
            "dateAdd" => (Self::DateAdd, 3..=3),
            "dateBetween" => (Self::DateBetween, 3..=3),
            "formatDate" => (Self::FormatDate, 1..=1),
            "year" => (Self::Year, 1..=1),
            "month" => (Self::Month, 1..=1),
            "day" => (Self::Day, 1..=1),
            "prop" => (Self::Prop, 1..=1),
            _ => return None,
        })
    }
}

/// `Err` 是提前定下的结果：参数里的错误、空值或类型不对。
type Outcome<'a> = Result<Value<'a>, Value<'a>>;

/// 参数个数在解析时已经核对过。
pub fn call<'a>(function: Function, args: &'a [Ast], scope: &impl Scope<'a>) -> Value<'a> {
    apply(function, args, scope).unwrap_or_else(|early| early)
}

/// 全部参数先算出来，有错误时得出第一个错误。
fn values<'a, const N: usize>(args: &'a [Ast], scope: &impl Scope<'a>) -> Result<[Value<'a>; N], Value<'a>> {
    let mut values = [const { Value::Empty }; N];
    for (slot, arg) in values.iter_mut().zip(args) {
        *slot = checked(eval(arg, scope))?;
    }
    Ok(values)
}

fn checked(value: Value<'_>) -> Outcome<'_> {
    if matches!(value, Value::Error(_)) { Err(value) } else { Ok(value) }
}

/// 空值得空，其他类型是类型错误。
fn number<'a>(value: Value<'a>) -> Result<f64, Value<'a>> {
    match value {
        Value::Number(number) => Ok(number),
        Value::Empty => Err(Value::Empty),
        _ => Err(TYPE_ERROR),
    }
}

fn text<'a>(value: Value<'a>) -> Result<Cow<'a, str>, Value<'a>> {
    match value {
        Value::Text(text) => Ok(text),
        Value::Empty => Err(Value::Empty),
        _ => Err(TYPE_ERROR),
    }
}

/// 只接受文本和空。
fn optional_text<'a>(value: Value<'a>) -> Result<Option<Cow<'a, str>>, Value<'a>> {
    match value {
        Value::Text(text) => Ok(Some(text)),
        Value::Empty => Ok(None),
        _ => Err(TYPE_ERROR),
    }
}

fn substring(text: Cow<'_, str>, range: Range<usize>) -> Cow<'_, str> {
    match text {
        Cow::Borrowed(text) => Cow::Borrowed(text.get(range).unwrap_or_default()),
        Cow::Owned(text) => Cow::Owned(text.get(range).unwrap_or_default().to_owned()),
    }
}

/// 日期或文本开头的自然日。空值是 None，认不出是类型错误。
fn leading_date<'a>(value: Value<'a>) -> Result<Option<Cow<'a, str>>, Value<'a>> {
    match value {
        Value::Empty => Ok(None),
        Value::Date(text) | Value::Text(text) if text.get(..10).is_some_and(is_calendar_date) => Ok(Some(substring(text, 0..10))),
        _ => Err(TYPE_ERROR),
    }
}

/// `day` 已经确认是有效的自然日。
fn date_parts(day: &str) -> (i64, i64, i64) {
    let mut parts = day.split('-').map(|part| part.parse().unwrap_or_default());
    let mut next = || parts.next().unwrap_or_default();
    (next(), next(), next())
}

fn pad(value: f64, width: usize) -> String {
    format!("{:0>width$}", js::number_to_string(value))
}

fn pad_date(year: f64, month: f64, day: f64) -> String {
    let sign = if year < 0.0 { "-" } else { "" };
    format!("{sign}{}-{}-{}", pad(year.abs(), 4), pad(month, 2), pad(day, 2))
}

fn days_in_month(year: i64, month: i64) -> f64 {
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    match month {
        2 => 28.0 + f64::from(u8::from(leap)),
        4 | 6 | 9 | 11 => 30.0,
        _ => 31.0,
    }
}

/// `new Date(Date.UTC(year, month, 0)).getUTCDate()`：超出时间值范围时为 NaN，0 到 99 年当作 1900 到 1999 年。
fn last_day(year: f64, month: f64) -> f64 {
    if !year.is_finite() || !month.is_finite() {
        return f64::NAN;
    }
    let mut year = year.trunc();
    if (0.0..=99.0).contains(&year) {
        year += 1900.0;
    }
    let month = month.trunc();
    if (-271_821.0..=275_760.0).contains(&year) && (year, month) >= (-271_821.0, 4.0) && (year, month) <= (275_760.0, 8.0) {
        days_in_month(year as i64, month as i64)
    } else {
        f64::NAN
    }
}

/// `day` 这天往后 `amount` 天。超出时间值范围时各部分都是 NaN。
fn shift_days(day: &str, day_of_month: f64, amount: f64) -> Option<String> {
    const MAX_DAYS: f64 = 100_000_000.0;
    let days = day_number(day).ok()? as f64 + (day_of_month + amount).trunc() - day_of_month;
    if days.is_nan() || days.abs() > MAX_DAYS {
        return Some(pad_date(f64::NAN, f64::NAN, f64::NAN));
    }
    let utc = js::utc_day(days as i64 * crate::domain::dates::DAY_MS);
    let (year, rest) = utc.split_at_checked(utc.len().checked_sub(6)?)?;
    let mut parts = rest.split('-').skip(1).map(|part| part.parse().ok());
    Some(pad_date(year.parse().ok()?, parts.next()??, parts.next()??))
}

/// 单位认不出时为 None。数量可以是小数或无穷大，结果照样拼成文字。
fn shift_date(day: &str, amount: f64, unit: &str) -> Option<String> {
    let (year, month, day_of_month) = date_parts(day);
    let (year, month, day_of_month) = (year as f64, month as f64, day_of_month as f64);
    let (year, month) = match unit {
        "day" => return shift_days(day, day_of_month, amount),
        "year" => (year + amount, month),
        "month" => {
            let total = year * 12.0 + (month - 1.0) + amount;
            ((total / 12.0).floor(), ((total % 12.0) + 12.0) % 12.0 + 1.0)
        }
        _ => return None,
    };
    let last = last_day(year, month);
    Some(pad_date(year, month, if last.is_nan() { last } else { day_of_month.min(last) }))
}

fn date_gap(from: &str, to: &str, unit: &str) -> Option<f64> {
    let (a, b) = (date_parts(from), date_parts(to));
    let gap = match unit {
        "day" => day_number(to).ok()? - day_number(from).ok()?,
        "month" => (b.0 - a.0) * 12 + (b.1 - a.1),
        "year" => b.0 - a.0,
        _ => return None,
    };
    Some(gap as f64)
}

/// 逐个看条件，遇到 `stop` 就定了；没定而又见过空值，结果是空。
fn combine<'a>(args: &'a [Ast], stop: bool, scope: &impl Scope<'a>) -> Value<'a> {
    let mut seen_empty = false;
    for arg in args {
        match eval(arg, scope) {
            error @ Value::Error(_) => return error,
            Value::Empty => seen_empty = true,
            Value::Bool(flag) if flag == stop => return Value::Bool(stop),
            Value::Bool(_) => {}
            _ => return TYPE_ERROR,
        }
    }
    if seen_empty { Value::Empty } else { Value::Bool(!stop) }
}

/// `min` 和 `max`：错误优先，其次从左到右先遇到的空值或别的类型。
fn fold_numbers<'a>(args: &'a [Ast], scope: &impl Scope<'a>, pick: fn(f64, f64) -> f64, start: f64) -> Outcome<'a> {
    let mut result = Ok(start);
    for arg in args {
        let value = number(checked(eval(arg, scope))?);
        result = result.and_then(|best| value.map(|next| if next.is_nan() { next } else { pick(best, next) }));
    }
    result.map(Value::Number)
}

fn apply<'a>(function: Function, args: &'a [Ast], scope: &impl Scope<'a>) -> Outcome<'a> {
    Ok(match function {
        Function::Abs => {
            let [value] = values(args, scope)?;
            Value::Number(number(value)?.abs())
        }
        Function::Round => {
            let [value] = values(args, scope)?;
            Value::Number(js::math_round(number(value)?))
        }
        // NaN 一旦进来就留到最后，和 `Math.min` 一样。
        Function::Min => fold_numbers(args, scope, |best, next| if best.is_nan() { best } else { best.min(next) }, f64::INFINITY)?,
        Function::Max => fold_numbers(args, scope, |best, next| if best.is_nan() { best } else { best.max(next) }, f64::NEG_INFINITY)?,
        Function::Mod => {
            let [left, right] = values(args, scope)?;
            if !matches!(left, Value::Number(_) | Value::Empty) || !matches!(right, Value::Number(_) | Value::Empty) {
                return Err(TYPE_ERROR);
            }
            let (left, right) = (number(left)?, number(right)?);
            if right == 0.0 { DIVIDE_ERROR } else { Value::Number(left % right) }
        }
        Function::If => {
            let [condition, yes, no] = args else { return Err(TYPE_ERROR) };
            match checked(eval(condition, scope))? {
                Value::Bool(true) => eval(yes, scope),
                Value::Bool(false) | Value::Empty => eval(no, scope),
                _ => TYPE_ERROR,
            }
        }
        Function::And => combine(args, false, scope),
        Function::Or => combine(args, true, scope),
        Function::Not => match values(args, scope)? {
            [Value::Bool(flag)] => Value::Bool(!flag),
            [Value::Empty] => Value::Empty,
            _ => TYPE_ERROR,
        },
        Function::Empty => {
            let [value] = values(args, scope)?;
            Value::Bool(match value {
                Value::Empty => true,
                Value::Text(text) => text.is_empty(),
                _ => false,
            })
        }
        Function::Concat => {
            let mut joined = String::new();
            for arg in args {
                match checked(eval(arg, scope))? {
                    Value::Number(number) => joined.push_str(&js::number_to_string(number)),
                    Value::Bool(flag) => joined.push_str(if flag { "true" } else { "false" }),
                    Value::Text(text) | Value::Date(text) => joined.push_str(&text),
                    Value::Empty | Value::Error(_) => {}
                }
            }
            Value::Text(joined.into())
        }
        Function::Length => match values(args, scope)? {
            [Value::Empty] => Value::Number(0.0),
            [value] => Value::Number(js::code_points(&text(value)?) as f64),
        },
        Function::Slice => {
            let [value, start, end] = values(args, scope)?;
            let value = text(value)?;
            let (Value::Number(start), Value::Number(end)) = (start, end) else { return Err(TYPE_ERROR) };
            if start < 0.0 || end < 0.0 {
                return Err(TYPE_ERROR);
            }
            // 按码点计；`as` 把 NaN 变 0、小数截掉、无穷大取到头，和 `Array.slice` 一致。
            let offset = |at: usize| value.char_indices().nth(at).map_or(value.len(), |(byte, _)| byte);
            let (from, to) = (offset(start as usize), offset(end as usize));
            Value::Text(substring(value, from..to.max(from)))
        }
        Function::Contains => {
            let [value, needle] = values(args, scope)?;
            let (value, needle) = (optional_text(value), optional_text(needle));
            Value::Bool(matches!((value?, needle?), (Some(value), Some(needle)) if value.contains(needle.as_ref())))
        }
        Function::Replace => {
            let [value, find, replacement] = values(args, scope)?;
            if matches!(value, Value::Empty) {
                optional_text(find)?;
                optional_text(replacement)?;
                return Err(Value::Empty);
            }
            let (Value::Text(value), Value::Text(find), Value::Text(replacement)) = (value, find, replacement) else {
                return Err(TYPE_ERROR);
            };
            if find.is_empty() {
                return Err(TYPE_ERROR);
            }
            Value::Text(if value.contains(find.as_ref()) { value.replacen(find.as_ref(), &replacement, 1).into() } else { value })
        }
        Function::Lower => {
            let [value] = values(args, scope)?;
            Value::Text(text(value)?.to_lowercase().into())
        }
        Function::Upper => {
            let [value] = values(args, scope)?;
            Value::Text(text(value)?.to_uppercase().into())
        }
        Function::Now => Value::Date(Cow::Borrowed(scope.today())),
        Function::DateAdd => {
            let [start, amount, unit] = values(args, scope)?;
            let (start, unit) = (leading_date(start)?, optional_text(unit)?);
            // 数量不是数字时结果是空，不报类型错误。
            let (Some(start), Value::Number(amount)) = (start, amount) else { return Err(Value::Empty) };
            let next = unit.and_then(|unit| shift_date(&start, amount, &unit));
            next.map_or(TYPE_ERROR, |next| Value::Date(next.into()))
        }
        Function::DateBetween => {
            let [start, end, unit] = values(args, scope)?;
            let (from, to, unit) = (leading_date(start)?, leading_date(end)?, optional_text(unit)?);
            let (Some(from), Some(to)) = (from, to) else { return Err(Value::Empty) };
            unit.and_then(|unit| date_gap(&from, &to, &unit)).map_or(TYPE_ERROR, Value::Number)
        }
        Function::FormatDate | Function::Year | Function::Month | Function::Day => {
            let [value] = values(args, scope)?;
            let Some(day) = leading_date(value)? else { return Err(Value::Empty) };
            let parts = date_parts(&day);
            match function {
                Function::Year => Value::Number(parts.0 as f64),
                Function::Month => Value::Number(parts.1 as f64),
                Function::Day => Value::Number(parts.2 as f64),
                _ => Value::Date(day),
            }
        }
        Function::Prop => match values(args, scope)? {
            [Value::Text(id)] => scope.property(&id),
            _ => TYPE_ERROR,
        },
    })
}
