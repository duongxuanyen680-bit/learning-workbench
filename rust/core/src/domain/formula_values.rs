//! 公式计算过程里的值：数字、文本、是否、日期、空和错误。

use std::borrow::Cow;

crate::text_enum!(FormulaErrorCode { Type = "type", Divide = "divide", Cycle = "cycle", Missing = "missing", Syntax = "syntax" });

/// 文本和日期尽量借用公式字面量和单元格里的字符串。
#[derive(Debug, Clone, PartialEq)]
pub enum Value<'a> {
    Number(f64),
    Text(Cow<'a, str>),
    Bool(bool),
    Date(Cow<'a, str>),
    Empty,
    Error(FormulaErrorCode),
}

pub const TYPE_ERROR: Value<'static> = Value::Error(FormulaErrorCode::Type);
pub const DIVIDE_ERROR: Value<'static> = Value::Error(FormulaErrorCode::Divide);
