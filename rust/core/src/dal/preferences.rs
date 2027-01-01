use super::User;
use crate::binds;
use crate::error::{AppError, Result};
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct AccentPreference {
    pub accent: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct GoalRecord {
    pub name: String,
    pub on: String,
}

pub fn is_accent(text: &str) -> bool {
    text.strip_prefix('#').is_some_and(|hex| hex.len() == 6 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

pub fn preference(user: &User) -> Result<AccentPreference> {
    let accent = user
        .db
        .first("SELECT accent FROM users WHERE id = ?", binds![user.id], |row| row.text_or_null("accent"))?
        .ok_or_else(|| AppError::internal("User is missing"))?;
    if accent.as_deref().is_some_and(|accent| !is_accent(accent)) {
        return Err(AppError::internal("Unexpected accent column"));
    }
    Ok(AccentPreference { accent })
}

pub fn set_accent(user: &User, accent: Option<String>) -> Result<AccentPreference> {
    if user.db.run("UPDATE users SET accent = ? WHERE id = ?", binds![accent, user.id])? == 0 {
        return Err(AppError::internal("User is missing"));
    }
    Ok(AccentPreference { accent })
}

pub fn goal(user: &User) -> Result<Option<GoalRecord>> {
    let stored = user.db.first("SELECT goal_name, goal_on FROM users WHERE id = ?", binds![user.id], |row| {
        Ok(row.text_or_null("goal_name")?.zip(row.text_or_null("goal_on")?))
    })?;
    Ok(stored.flatten().map(|(name, on)| GoalRecord { name, on }))
}

/// None 清除目标。
pub fn put_goal(user: &User, goal: Option<GoalRecord>) -> Result<Option<GoalRecord>> {
    let (name, on) = goal.as_ref().map(|goal| (&goal.name, &goal.on)).unzip();
    user.db.run("UPDATE users SET goal_name = ?, goal_on = ? WHERE id = ?", binds![name, on, user.id])?;
    Ok(goal)
}
