//! 公式的写法：切分、解析，以及在原文里换掉 prop 的参数。

use crate::domain::formula_functions::Function;
use crate::error::{AppError, Result, invalid, refusals::FORMULA_SYNTAX};
use std::ops::Range;

const MAX_FORMULA_SOURCE: usize = 1000;
const MAX_FORMULA_NODES: usize = 64;
const MAX_FORMULA_NESTING: usize = 8;
const MAX_FORMULA_STRING: usize = 500;
/// 存进库里的公式用编号指列，比写的时候长。
pub const STORED_FORMULA_LIMIT: usize = 4096;

/// `&&`、`||`、`!` 解析成同名函数的调用。
#[derive(Debug, Clone, PartialEq)]
pub enum Ast {
    Number(f64),
    Text(String),
    Bool(bool),
    Call(Function, Vec<Ast>),
    Negate(Box<Ast>),
    Binary(Operator, Box<Ast>, Box<Ast>),
    /// 已经换成列位置的 `prop("编号")`。
    Column(usize),
}

impl Ast {
    /// 能认出的 `prop("编号")` 换成列位置，取值时不用再按编号查。
    pub fn bind(&mut self, column: &impl Fn(&str) -> Option<usize>) {
        match self {
            Self::Call(Function::Prop, args) => {
                if let [Self::Text(id)] = args.as_slice()
                    && let Some(index) = column(id)
                {
                    *self = Self::Column(index);
                    return;
                }
                args.iter_mut().for_each(|arg| arg.bind(column));
            }
            Self::Call(_, args) => args.iter_mut().for_each(|arg| arg.bind(column)),
            Self::Negate(arg) => arg.bind(column),
            Self::Binary(_, left, right) => {
                left.bind(column);
                right.bind(column);
            }
            Self::Number(_) | Self::Text(_) | Self::Bool(_) | Self::Column(_) => {}
        }
    }

    /// 直接写出的列编号，按出现次序，可以重复。
    pub fn prop_ids(&self) -> Vec<&str> {
        let mut ids = Vec::new();
        self.collect_prop_ids(&mut ids);
        ids
    }

    fn collect_prop_ids<'a>(&'a self, ids: &mut Vec<&'a str>) {
        match self {
            Self::Call(function, args) => {
                if *function == Function::Prop
                    && let Some(Self::Text(id)) = args.first()
                {
                    ids.push(id);
                }
                args.iter().for_each(|arg| arg.collect_prop_ids(ids));
            }
            Self::Negate(arg) => arg.collect_prop_ids(ids),
            Self::Binary(_, left, right) => {
                left.collect_prop_ids(ids);
                right.collect_prop_ids(ids);
            }
            Self::Number(_) | Self::Text(_) | Self::Bool(_) | Self::Column(_) => {}
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Operator {
    Equal,
    NotEqual,
    Greater,
    GreaterOrEqual,
    Less,
    LessOrEqual,
    Add,
    Subtract,
    Multiply,
    Divide,
}

/// 写在两边中间的记号。
#[derive(Debug, Clone, Copy, PartialEq)]
enum Infix {
    /// `&&` 和 `||`。
    Logic(Function),
    Binary(Operator),
}

impl Infix {
    /// 结合得多紧。
    fn precedence(self) -> u8 {
        use Operator::{Add, Divide, Multiply, Subtract};
        match self {
            Self::Logic(Function::Or) => 1,
            Self::Logic(_) => 2,
            Self::Binary(Add | Subtract) => 4,
            Self::Binary(Multiply | Divide) => 5,
            Self::Binary(_) => 3,
        }
    }
}

#[derive(Debug, PartialEq)]
enum Token<'a> {
    Number(f64),
    Text(String),
    Name(&'a str),
    Infix(Infix),
    Not,
    Open,
    Close,
    Comma,
}

fn binary<'a>(operator: Operator) -> Token<'a> {
    Token::Infix(Infix::Binary(operator))
}

fn refused() -> AppError {
    AppError::validation(FORMULA_SYNTAX)
}

/// 每个记号和它在原文里的字节范围。
fn tokenize(source: &str) -> Result<Vec<(Token<'_>, Range<usize>)>> {
    let mut tokens = Vec::new();
    let mut chars = source.char_indices().peekable();
    while let Some((start, first)) = chars.next() {
        let mut then = |next: char| chars.next_if(|&(_, c)| c == next).is_some();
        let token = match first {
            ' ' | '\n' | '\t' | '\r' => continue,
            '(' => Token::Open,
            ')' => Token::Close,
            ',' => Token::Comma,
            '&' if then('&') => Token::Infix(Infix::Logic(Function::And)),
            '|' if then('|') => Token::Infix(Infix::Logic(Function::Or)),
            '=' if then('=') => binary(Operator::Equal),
            '!' if then('=') => binary(Operator::NotEqual),
            '>' if then('=') => binary(Operator::GreaterOrEqual),
            '<' if then('=') => binary(Operator::LessOrEqual),
            '>' => binary(Operator::Greater),
            '<' => binary(Operator::Less),
            '+' => binary(Operator::Add),
            '-' => binary(Operator::Subtract),
            '*' => binary(Operator::Multiply),
            '/' => binary(Operator::Divide),
            '!' => Token::Not,
            '"' => {
                let mut text = String::new();
                loop {
                    match chars.next().ok_or_else(refused)?.1 {
                        '"' => break,
                        '\\' => match chars.next() {
                            Some((_, escaped @ ('\\' | '"'))) => text.push(escaped),
                            _ => return Err(refused()),
                        },
                        '\n' | '\r' => return Err(refused()),
                        other => text.push(other),
                    }
                }
                if text.chars().count() > MAX_FORMULA_STRING {
                    return Err(refused());
                }
                Token::Text(text)
            }
            '0'..='9' => {
                let mut digits = || std::iter::from_fn(|| chars.next_if(|(_, c)| c.is_ascii_digit())).count();
                digits();
                if chars.next_if(|&(_, c)| c == '.').is_some()
                    && std::iter::from_fn(|| chars.next_if(|(_, c)| c.is_ascii_digit())).count() == 0
                {
                    return Err(refused());
                }
                let end = chars.peek().map_or(source.len(), |&(at, _)| at);
                let number = source.get(start..end).and_then(|text| text.parse::<f64>().ok()).filter(|value| value.is_finite());
                Token::Number(number.ok_or_else(refused)?)
            }
            'A'..='Z' | 'a'..='z' | '_' => {
                while chars.next_if(|&(_, c)| c.is_ascii_alphanumeric() || c == '_').is_some() {}
                let end = chars.peek().map_or(source.len(), |&(at, _)| at);
                Token::Name(source.get(start..end).ok_or_else(refused)?)
            }
            _ => return Err(refused()),
        };
        let end = chars.peek().map_or(source.len(), |&(at, _)| at);
        tokens.push((token, start..end));
    }
    Ok(tokens)
}

struct Parser<'a> {
    tokens: std::iter::Peekable<std::vec::IntoIter<(Token<'a>, Range<usize>)>>,
    nodes: usize,
}

impl<'a> Parser<'a> {
    fn next(&mut self) -> Result<Token<'a>> {
        self.tokens.next().map(|(token, _)| token).ok_or_else(refused)
    }

    fn next_is(&mut self, wanted: Token<'_>) -> bool {
        self.tokens.next_if(|(token, _)| *token == wanted).is_some()
    }

    fn expect(&mut self, wanted: Token<'_>) -> Result<()> {
        if self.next_is(wanted) { Ok(()) } else { Err(refused()) }
    }

    /// 记一个节点。读到运算符、函数名和字面量时就记，递归因此不会深过节点上限。
    fn count(&mut self) -> Result<()> {
        self.nodes += 1;
        if self.nodes > MAX_FORMULA_NODES { Err(refused()) } else { Ok(()) }
    }

    /// `depth` 是外面套了几层函数，`min` 是这里还能接的最松运算。
    fn expression(&mut self, depth: usize, min: u8) -> Result<Ast> {
        let left = self.unary(depth)?;
        self.infix(left, depth, min)
    }

    /// 接着 `left` 往右读。
    fn infix(&mut self, mut left: Ast, depth: usize, min: u8) -> Result<Ast> {
        while let Some(&(Token::Infix(infix), _)) = self.tokens.peek()
            && infix.precedence() >= min
        {
            self.tokens.next();
            self.count()?;
            let right = self.expression(depth, infix.precedence() + 1)?;
            left = match infix {
                Infix::Logic(function) => Ast::Call(function, vec![left, right]),
                Infix::Binary(operator) => Ast::Binary(operator, Box::new(left), Box::new(right)),
            };
        }
        Ok(left)
    }

    fn unary(&mut self, depth: usize) -> Result<Ast> {
        let minus = Token::Infix(Infix::Binary(Operator::Subtract));
        let mut prefixes = Vec::new();
        while let Some((prefix, _)) = self.tokens.next_if(|(token, _)| *token == Token::Not || *token == minus) {
            self.count()?;
            prefixes.push(prefix);
        }
        let operand = self.primary(depth)?;
        Ok(prefixes.into_iter().rev().fold(operand, |ast, prefix| match prefix {
            Token::Not => Ast::Call(Function::Not, vec![ast]),
            _ => Ast::Negate(Box::new(ast)),
        }))
    }

    fn primary(&mut self, depth: usize) -> Result<Ast> {
        let literal = match self.next()? {
            Token::Number(number) => Ast::Number(number),
            Token::Text(text) => Ast::Text(text),
            Token::Name(name @ ("true" | "false")) => {
                if self.next_is(Token::Open) {
                    return Err(refused());
                }
                Ast::Bool(name == "true")
            }
            Token::Name(name) => {
                self.expect(Token::Open)?;
                return self.call(name, depth + 1);
            }
            Token::Open => return self.group(depth),
            _ => return Err(refused()),
        };
        self.count()?;
        Ok(literal)
    }

    /// 括号里的式子，第一个左括号已经吃掉。连着的左括号不递归，多少层都行。
    fn group(&mut self, depth: usize) -> Result<Ast> {
        let mut open = 1;
        while self.next_is(Token::Open) {
            open += 1;
        }
        let mut inner = self.expression(depth, 0)?;
        self.expect(Token::Close)?;
        for _ in 1..open {
            inner = self.infix(inner, depth, 0)?;
            self.expect(Token::Close)?;
        }
        Ok(inner)
    }

    /// 左括号已经吃掉。
    fn call(&mut self, name: &str, depth: usize) -> Result<Ast> {
        if depth > MAX_FORMULA_NESTING {
            return Err(refused());
        }
        let (function, arity) = Function::lookup(name).ok_or_else(refused)?;
        self.count()?;
        let mut args = Vec::new();
        if !self.next_is(Token::Close) {
            loop {
                args.push(self.expression(depth, 0)?);
                if !self.next_is(Token::Comma) {
                    break;
                }
            }
            self.expect(Token::Close)?;
        }
        if !arity.contains(&args.len()) {
            return Err(refused());
        }
        Ok(Ast::Call(function, args))
    }
}

pub fn parse_source(source: &str, max_code_points: usize) -> Result<Ast> {
    if !(1..=max_code_points).contains(&source.chars().count()) {
        return invalid(FORMULA_SYNTAX);
    }
    let mut parser = Parser { tokens: tokenize(source)?.into_iter().peekable(), nodes: 0 };
    let ast = parser.expression(0, 0)?;
    if parser.tokens.next().is_some() { invalid(FORMULA_SYNTAX) } else { Ok(ast) }
}

/// 只换 `prop("…")` 里的字符串，其余原样保留。
fn rewrite_prop_literals(source: &str, max_code_points: usize, map: impl Fn(&str) -> Result<String>) -> Result<String> {
    parse_source(source, max_code_points)?;
    let mut out = String::with_capacity(source.len());
    let mut copied = 0;
    for window in tokenize(source)?.windows(4) {
        if let [(Token::Name("prop"), _), (Token::Open, _), (Token::Text(value), span), (Token::Close, _)] = window {
            let replacement = map(value)?.replace('\\', "\\\\").replace('"', "\\\"");
            out.push_str(source.get(copied..span.start).unwrap_or_default());
            out.extend(["\"", &replacement, "\""]);
            copied = span.end;
        }
    }
    out.push_str(source.get(copied..).unwrap_or_default());
    Ok(out)
}

/// 把写公式时用的列名换成编号，得到存进库里的公式。认不出的名字、换完超长都拒绝。
pub fn compile_formula(source: &str, property_id: impl Fn(&str) -> Option<String>) -> Result<String> {
    let stored = rewrite_prop_literals(source, MAX_FORMULA_SOURCE, |name| property_id(name).ok_or_else(refused))?;
    if stored.chars().count() > STORED_FORMULA_LIMIT { invalid(FORMULA_SYNTAX) } else { Ok(stored) }
}

/// 把编号换回列名给人看。认不出的编号原样留着，整条解析不了时返回原文。
pub fn display_formula(source: &str, name_of: impl Fn(&str) -> Option<String>) -> String {
    rewrite_prop_literals(source, STORED_FORMULA_LIMIT, |id| Ok(name_of(id).unwrap_or_else(|| id.to_owned())))
        .unwrap_or_else(|_| source.to_owned())
}

/// 公式里直接写出的列编号，按出现次序，可以重复。解析不了时为空。
pub fn formula_prop_ids(source: &str) -> Vec<String> {
    parse_source(source, STORED_FORMULA_LIMIT).map_or_else(|_| Vec::new(), |ast| ast.prop_ids().into_iter().map(str::to_owned).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, from_value};
    use std::collections::HashMap;

    type Names = HashMap<String, String>;

    #[test]
    fn parses_and_rewrites_like_the_recorded_cases() {
        let mut cases: Vec<Value> = serde_json::from_str(include_str!("formula_syntax_cases.json")).unwrap();
        let (names, labels): (Names, Names) = from_value(cases.remove(0)).unwrap();
        assert!(cases.len() > 500);
        for case in cases {
            let (source, stored, shown, ids): (String, Option<String>, String, Vec<String>) = from_value(case).unwrap();
            let compiled = compile_formula(&source, |name| names.get(name).cloned());
            if let Err(error) = &compiled {
                assert_eq!(error.to_string(), "Invalid formula", "{source}");
            }
            assert_eq!(compiled.ok(), stored, "{source}");
            assert_eq!(display_formula(stored.as_deref().unwrap_or(&source), |id| labels.get(id).cloned()), shown, "{source}");
            assert_eq!(formula_prop_ids(&source), ids, "{source}");
        }
    }
}
