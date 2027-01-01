use super::User;
use super::db::Row;
use crate::binds;
use crate::domain::pages::LivePage;
use crate::error::Result;

pub const LIVE_COLUMNS: &str = "id, parent_id, title, icon, is_favorite, created_at, updated_at, version";

pub fn live_page(row: &Row) -> Result<LivePage> {
    Ok(LivePage {
        id: row.text("id")?,
        parent_id: row.text_or_null("parent_id")?,
        title: row.text("title")?,
        icon: row.text_or_null("icon")?,
        is_favorite: row.int("is_favorite")? == 1,
        created_at: row.iso("created_at")?,
        updated_at: row.iso("updated_at")?,
        version: row.int("version")?,
    })
}

pub fn get_page(user: &User, id: &str) -> Result<Option<LivePage>> {
    user.db.first(
        &format!("SELECT {LIVE_COLUMNS} FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL"),
        binds![user.id, id],
        live_page,
    )
}
