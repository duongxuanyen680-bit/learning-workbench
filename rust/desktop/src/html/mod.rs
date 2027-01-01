//! 网页展台：登记本机网页，在隔离的地址下显示。

pub mod api;
pub mod protocol;
pub mod registry;

#[cfg(test)]
#[cfg(unix)]
mod tests;
