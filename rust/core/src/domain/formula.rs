//! 按解析好的公式取值。

use crate::domain::cells::PublicCell;
use crate::domain::formula_functions::call;
use crate::domain::formula_syntax::{Ast, Operator};
use crate::domain::formula_values::{DIVIDE_ERROR, TYPE_ERROR, Value};
use crate::js;
use std::borrow::Cow;
use std::cmp::Ordering;

/// 公式从哪里读别的列，以及今天是哪天。
pub trait Scope<'a> {
    /// 按编号读本行的一列。
    fn property(&self, id: &str) -> Value<'a>;
    /// 按 `Ast::bind` 给出的位置读本行的一列。
    fn column(&self, index: usize) -> Value<'a>;
    /// 台北今天。
    fn today(&self) -> &'a str;
}

pub fn public_value(value: Value<'_>) -> Option<PublicCell> {
    Some(match value {
        Value::Empty => return None,
        Value::Number(number) => PublicCell::Number(number),
        Value::Text(text) | Value::Date(text) => PublicCell::Text(text.into_owned()),
        Value::Bool(flag) => PublicCell::Bool(flag),
        Value::Error(error) => PublicCell::Error { error },
    })
}

/// 多个名字连成一段文字，一个都没有时是空。
pub fn join_names<'a>(names: impl IntoIterator<Item = &'a str>) -> Value<'a> {
    let names: Vec<&str> = names.into_iter().collect();
    match names.as_slice() {
        [] => Value::Empty,
        [only] => Value::Text(Cow::Borrowed(only)),
        _ => Value::Text(names.join("、").into()),
    }
}

pub fn eval<'a>(ast: &'a Ast, scope: &impl Scope<'a>) -> Value<'a> {
    match ast {
        Ast::Number(number) => Value::Number(*number),
        Ast::Text(text) => Value::Text(Cow::Borrowed(text)),
        Ast::Bool(flag) => Value::Bool(*flag),
        Ast::Column(index) => scope.column(*index),
        Ast::Call(function, args) => call(*function, args, scope),
        Ast::Negate(arg) => match eval(arg, scope) {
            Value::Number(number) => Value::Number(-number),
            value @ (Value::Empty | Value::Error(_)) => value,
            _ => TYPE_ERROR,
        },
        Ast::Binary(operator, left, right) => binary(*operator, eval(left, scope), eval(right, scope)),
    }
}

fn binary<'a>(operator: Operator, left: Value<'a>, right: Value<'a>) -> Value<'a> {
    use Operator::{Add, Divide, Equal, Greater, GreaterOrEqual, Less, LessOrEqual, Multiply, NotEqual, Subtract};
    match (left, right) {
        (error @ Value::Error(_), _) | (_, error @ Value::Error(_)) => error,
        (left, right) => match operator {
            Add | Subtract | Multiply | Divide => match (left, right) {
                (Value::Empty, _) | (_, Value::Empty) => Value::Empty,
                (Value::Number(_), Value::Number(right)) if operator == Divide && right == 0.0 => DIVIDE_ERROR,
                (Value::Number(left), Value::Number(right)) => Value::Number(match operator {
                    Add => left + right,
                    Subtract => left - right,
                    Multiply => left * right,
                    _ => left / right,
                }),
                _ => TYPE_ERROR,
            },
            Equal | NotEqual => {
                let same = match (left, right) {
                    (Value::Empty, Value::Empty) => true,
                    (Value::Empty, _) | (_, Value::Empty) => false,
                    (Value::Number(left), Value::Number(right)) => left == right,
                    (Value::Bool(left), Value::Bool(right)) => left == right,
                    (Value::Text(left), Value::Text(right)) | (Value::Date(left), Value::Date(right)) => left == right,
                    _ => return TYPE_ERROR,
                };
                Value::Bool(same == (operator == Equal))
            }
            Greater | GreaterOrEqual | Less | LessOrEqual => {
                let order = match (left, right) {
                    (Value::Empty, _) | (_, Value::Empty) => return Value::Bool(false),
                    // 和 NaN 比较时既不大也不小，按相等算。
                    (Value::Number(left), Value::Number(right)) => left.partial_cmp(&right).unwrap_or(Ordering::Equal),
                    (Value::Text(left), Value::Text(right)) | (Value::Date(left), Value::Date(right)) => js::compare(&left, &right),
                    _ => return TYPE_ERROR,
                };
                Value::Bool(match operator {
                    Greater => order.is_gt(),
                    GreaterOrEqual => order.is_ge(),
                    Less => order.is_lt(),
                    _ => order.is_le(),
                })
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::formula_syntax::{STORED_FORMULA_LIMIT, parse_source};
    use crate::domain::formula_values::FormulaErrorCode;
    use std::collections::HashMap;

    struct Table<'a>(&'a HashMap<&'a str, Value<'a>>, &'a str);

    impl<'a> Scope<'a> for Table<'a> {
        fn property(&self, id: &str) -> Value<'a> {
            self.0.get(id).cloned().unwrap_or(Value::Error(FormulaErrorCode::Missing))
        }

        fn column(&self, _index: usize) -> Value<'a> {
            Value::Error(FormulaErrorCode::Missing)
        }

        fn today(&self) -> &'a str {
            self.1
        }
    }

    fn decode(text: &str) -> Value<'_> {
        match text.split_once(':') {
            Some(("n", number)) => Value::Number(number.parse().unwrap()),
            Some(("s", text)) => Value::Text(text.into()),
            Some(("d", date)) => Value::Date(date.into()),
            Some(("b", flag)) => Value::Bool(flag == "true"),
            Some(("e", code)) => Value::Error(FormulaErrorCode::parse(code).unwrap()),
            _ => Value::Empty,
        }
    }

    fn encode(value: &Value<'_>) -> String {
        match value {
            Value::Number(number) => format!("n:{}", js::number_to_string(*number)),
            Value::Text(text) => format!("s:{text}"),
            Value::Date(date) => format!("d:{date}"),
            Value::Bool(flag) => format!("b:{flag}"),
            Value::Empty => "z".to_owned(),
            Value::Error(code) => format!("e:{}", code.as_str()),
        }
    }

    #[test]
    fn evaluates_like_the_recorded_cases() {
        let cases: Vec<(String, String)> = serde_json::from_str(include_str!("formula_eval_cases.json")).unwrap();
        let (values, cases): (Vec<_>, Vec<_>) = cases.iter().partition(|(source, _)| source.starts_with('@'));
        let values = values.iter().map(|(name, value)| (&name[1..], decode(value))).collect();
        assert!(cases.len() > 2000);
        for (source, expected) in cases {
            let ast = parse_source(source, STORED_FORMULA_LIMIT).unwrap();
            assert_eq!(&encode(&eval(&ast, &Table(&values, "2027-01-01"))), expected, "{source}");
        }
    }
}
