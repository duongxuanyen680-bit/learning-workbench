//! 学习工作台的本机后端：业务规则、数据访问、接口路由和工作区运行时。
//!
//! 层次只能朝下引用：`runtime` → `api` → `dal` → `domain` → `js`。

pub mod api;
pub mod dal;
pub mod domain;
pub mod error;
pub mod http;
pub mod js;
pub mod runtime;

pub use error::{AppError, Result};
