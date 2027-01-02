//! 接口路由。读取请求、检查参数、调用数据层、写出响应。

pub mod blocks;
pub mod databases;
pub mod files;
pub mod modules;
pub mod pages;
pub mod review;
pub mod settings;

use crate::dal::User;
use crate::error::Result;
use crate::http::{Request, Response};
use crate::runtime::assets::Assets;

/// 处理一个请求。路由各自认领路径，没有认领时交给下一个，返回 None。
pub fn handle(request: &mut Request, user: &User, assets: &Assets) -> Response {
    route(request, user, assets).unwrap_or_else(Response::from)
}

fn route(request: &mut Request, user: &User, assets: &Assets) -> Result<Response> {
    let path = request.path().to_owned();
    let Some(rest) = path.strip_prefix("/api/") else { return Ok(assets.serve(&request.method, &path)) };
    let segments: Vec<&str> = rest.split('/').collect();
    // 原来的路由用 `[^/]+` 匹配编号，空的一段不匹配任何接口。
    if segments.iter().any(|segment| segment.is_empty()) {
        return Ok(Response::not_found());
    }
    for route in [settings::route, modules::route, review::route, databases::route, files::route, blocks::route, pages::route] {
        if let Some(response) = route(request, &segments, user)? {
            return Ok(response);
        }
    }
    Ok(Response::not_found())
}
