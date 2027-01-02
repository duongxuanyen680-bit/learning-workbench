use super::User;
use super::db::Statement;
use crate::binds;
use crate::domain::subjects::{StoredSubject, SubjectName, SubjectPatch};
use crate::error::{AppError, Result};
use crate::js;

/// 没有科目，或科目已经删掉的复习条目。
pub const UNCATEGORIZED: &str = "(subject_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM review_subjects AS owned
  WHERE owned.user_id = review_items.user_id AND owned.id = review_items.subject_id
))";

pub struct SubjectList {
    pub subjects: Vec<StoredSubject>,
    pub uncategorized_count: i64,
}

pub enum SubjectDelete {
    Done {
        moved_count: u64,
    },
    /// 科目下还有条目，没有删。
    HasItems {
        item_count: i64,
    },
}

pub fn require_owned_subject(user: &User, subject_id: Option<&str>) -> Result<()> {
    let Some(id) = subject_id else { return Ok(()) };
    if user.db.exists("SELECT 1 FROM review_subjects WHERE user_id = ? AND id = ?", binds![user.id, id])? {
        return Ok(());
    }
    Err(AppError::Validation { code: "subject_not_found", message: "Subject was not found".into() })
}

pub fn subjects(user: &User) -> Result<Vec<StoredSubject>> {
    user.db.all(
        "SELECT id, name, color_seq, color,
                (SELECT COUNT(*) FROM review_items
                 WHERE review_items.user_id = review_subjects.user_id
                   AND review_items.subject_id = review_subjects.id) AS item_count
         FROM review_subjects WHERE user_id = ?
         ORDER BY color_seq ASC, created_at ASC, id ASC",
        binds![user.id],
        |row| {
            Ok(StoredSubject {
                id: row.text("id")?,
                name: row.text("name")?,
                color_seq: row.int("color_seq")?,
                color: row.text_or_null("color")?,
                item_count: row.int("item_count")?,
            })
        },
    )
}

pub fn list(user: &User) -> Result<SubjectList> {
    let subjects = subjects(user)?;
    let count = user.db.first(
        &format!("SELECT COUNT(*) AS n FROM review_items WHERE user_id = ? AND {UNCATEGORIZED}"),
        binds![user.id],
        |row| row.int("n"),
    )?;
    Ok(SubjectList { subjects, uncategorized_count: count.unwrap_or(0) })
}

pub fn subject(user: &User, id: &str) -> Result<Option<StoredSubject>> {
    Ok(subjects(user)?.into_iter().find(|subject| subject.id == id))
}

fn name_taken(error: AppError) -> AppError {
    if error.to_string().contains("UNIQUE") { AppError::conflict("Subject name is taken") } else { error }
}

pub fn create(user: &User, input: &SubjectName) -> Result<StoredSubject> {
    let id = js::random_uuid();
    user.db
        .batch(vec![
            Statement::new(
                "INSERT INTO review_subjects (user_id, id, name, name_key, color_seq, color, created_at)
                 SELECT ?, ?, ?, ?, next_subject_color_seq, NULL, ? FROM users WHERE id = ?",
                binds![user.id, id, input.name, input.key, user.now, user.id],
            ),
            Statement::new("UPDATE users SET next_subject_color_seq = next_subject_color_seq + 1 WHERE id = ?", binds![user.id]),
        ])
        .map_err(name_taken)?;
    subject(user, &id)?.ok_or_else(|| AppError::internal("Subject did not persist"))
}

pub fn patch(user: &User, id: &str, patch: SubjectPatch) -> Result<Option<StoredSubject>> {
    let Some(current) = subject(user, id)? else { return Ok(None) };
    let color = match patch.color {
        None => current.color,
        Some(color) => color.map(|swatch| swatch.as_str().to_owned()),
    };
    match patch.name {
        None => user.db.run("UPDATE review_subjects SET color = ? WHERE user_id = ? AND id = ?", binds![color, user.id, id]),
        Some(name) => user.db.run(
            "UPDATE review_subjects SET name = ?, name_key = ?, color = ? WHERE user_id = ? AND id = ?",
            binds![name.name, name.key, color, user.id, id],
        ),
    }
    .map_err(name_taken)?;
    subject(user, id)
}

/// `move_to_none` 时条目改为未分类；否则科目下有条目就不删。
pub fn delete(user: &User, id: &str, move_to_none: bool) -> Result<Option<SubjectDelete>> {
    if subject(user, id)?.is_none() {
        return Ok(None);
    }
    if move_to_none {
        let written = user.db.batch(vec![
            Statement::new("UPDATE review_items SET subject_id = NULL WHERE user_id = ? AND subject_id = ?", binds![user.id, id]),
            Statement::new("DELETE FROM review_subjects WHERE user_id = ? AND id = ?", binds![user.id, id]),
        ])?;
        return Ok(match written.as_slice() {
            [moved_count, deleted] if *deleted > 0 => Some(SubjectDelete::Done { moved_count: *moved_count }),
            _ => None,
        });
    }
    let removed = user.db.run(
        "DELETE FROM review_subjects WHERE user_id = ? AND id = ?
         AND NOT EXISTS (SELECT 1 FROM review_items WHERE user_id = ? AND subject_id = ?)",
        binds![user.id, id, user.id, id],
    )?;
    if removed > 0 {
        return Ok(Some(SubjectDelete::Done { moved_count: 0 }));
    }
    Ok(subject(user, id)?.map(|still| SubjectDelete::HasItems { item_count: still.item_count }))
}
