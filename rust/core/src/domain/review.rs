//! 复习排期、每日队列和统计。日期都是台北自然日。

use crate::domain::dates::{add_taipei_days, day_number, today_taipei};
use crate::domain::ids::parse_row_id;
use crate::domain::values::{has_control_character, read_record};
use crate::error::{Result, invalid};
use crate::js::{self, Object, Value};
use crate::text_enum;
use indexmap::IndexMap;
use serde::{Serialize, Serializer};
use std::collections::{BTreeMap, BTreeSet};

pub const DEFAULT_LADDER: [i64; 6] = [1, 2, 4, 7, 15, 30];
pub const DEFAULT_DAILY_CAP: i64 = 30;
const REVIEW_FIELDS: [&str; 6] = ["kind", "intervalDays", "dueOn", "status", "source", "subjectId"];
const MAX_LADDER_STEPS: usize = 12;
const MAX_INTERVAL_DAYS: i64 = 3650;
const MAX_DAILY_CAP: i64 = 500;
const MAX_SOURCE_LENGTH: usize = 2000;
const UNFILLED_CAUSE_KEY: &str = "unfilled";
const UNFILLED_CAUSE_LABEL: &str = "未填";
const BAD_ANSWER: &str = "Invalid review answer";

text_enum!(ReviewKind { Mistake = "mistake", Card = "card" });
text_enum!(ReviewStatus { Learning = "learning", Mastered = "mastered" });
text_enum!(ReviewResult { Remember = "remember", Forgot = "forgot" });
text_enum!(CauseKey { Forgot = "forgot", Confused = "confused", Incomplete = "incomplete", Other = "other" });

impl CauseKey {
    fn label(self) -> &'static str {
        match self {
            Self::Forgot => "想不起来",
            Self::Confused => "记混了",
            Self::Incomplete => "记不全",
            Self::Other => "其他",
        }
    }
}

/// 复习到哪一步。没有到期日就是已掌握。
#[derive(Debug, Clone, PartialEq)]
pub struct Schedule {
    pub interval_days: i64,
    pub due_on: Option<String>,
}

impl Schedule {
    pub fn status(&self) -> ReviewStatus {
        if self.due_on.is_some() { ReviewStatus::Learning } else { ReviewStatus::Mastered }
    }
}

impl Serialize for Schedule {
    fn serialize<S: Serializer>(&self, out: S) -> std::result::Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Fields<'a> {
            interval_days: i64,
            status: ReviewStatus,
            due_on: Option<&'a str>,
        }
        Fields { interval_days: self.interval_days, status: self.status(), due_on: self.due_on.as_deref() }.serialize(out)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewItem {
    pub id: String,
    pub kind: ReviewKind,
    pub source: Option<String>,
    pub subject_id: Option<String>,
    pub created_on: String,
    pub created_at: i64,
    pub trashed: bool,
    #[serde(flatten)]
    pub schedule: Schedule,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewLog {
    pub id: String,
    pub item_id: String,
    pub subject_id: Option<String>,
    pub created_at: i64,
    pub taipei_on: String,
    pub interval_before: i64,
    pub interval_after: i64,
    pub status_before: ReviewStatus,
    pub due_before: String,
    pub due_after: Option<String>,
    pub session_id: String,
    pub result: ReviewResult,
    /// 记得时一定为 None。
    pub cause_key: Option<CauseKey>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewLibraryView {
    ladder: Vec<i64>,
    daily_cap: i64,
    today: String,
    fields: [&'static str; 6],
    cause_labels: IndexMap<&'static str, &'static str>,
}

#[derive(Debug, Serialize)]
pub struct ReviewLibraryCreated {
    #[serde(flatten)]
    pub view: ReviewLibraryView,
    pub created: bool,
}

#[derive(Debug)]
pub struct ReviewItemCreate {
    pub kind: ReviewKind,
    pub source: Option<String>,
    pub subject_id: Option<String>,
}

#[derive(Debug)]
pub struct ReviewLibraryPatch {
    pub ladder: Option<Vec<i64>>,
    pub daily_cap: Option<i64>,
}

#[derive(Debug)]
pub struct ReviewAnswer {
    pub session_id: String,
    pub result: ReviewResult,
    pub cause_key: Option<CauseKey>,
}

#[derive(Debug, Serialize)]
pub struct ActivityDay {
    date: String,
    remember: usize,
    forgot: usize,
}

#[derive(Debug, Default, Serialize)]
pub struct Streaks {
    current: usize,
    longest: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubjectDue {
    subject_id: Option<String>,
    due: usize,
}

#[derive(Debug, Serialize)]
pub struct CauseGroup {
    key: &'static str,
    label: &'static str,
    count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSummary {
    activity: Vec<ActivityDay>,
    streaks: Streaks,
    due_by_subject: Vec<SubjectDue>,
    cause_groups: Vec<CauseGroup>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewQueue {
    items: Vec<ReviewItem>,
    deferred_count: usize,
}

pub fn library_view(ladder: Vec<i64>, daily_cap: i64, now: i64) -> Result<ReviewLibraryView> {
    let labels = CauseKey::ALL.iter().map(|key| (key.as_str(), key.label())).chain([(UNFILLED_CAUSE_KEY, UNFILLED_CAUSE_LABEL)]);
    Ok(ReviewLibraryView { ladder, daily_cap, today: today_taipei(now)?, fields: REVIEW_FIELDS, cause_labels: labels.collect() })
}

/// 整数且在 1 到 `max` 之间。
fn whole(value: &Value, max: i64) -> Option<i64> {
    value.as_f64().and_then(js::safe_integer).filter(|number| (1..=max).contains(number))
}

/// 间隔天数，必须逐级变大。
pub fn parse_ladder(value: &Value) -> Result<Vec<i64>> {
    value
        .as_array()
        .filter(|steps| (1..=MAX_LADDER_STEPS).contains(&steps.len()))
        .and_then(|steps| steps.iter().map(|step| whole(step, MAX_INTERVAL_DAYS)).collect::<Option<Vec<_>>>())
        .filter(|steps| steps.is_sorted_by(|a, b| a < b))
        .map_or_else(|| invalid("Invalid ladder"), Ok)
}

fn record<'a>(value: &'a Value, allowed: &[&str]) -> Result<&'a Object> {
    let body = read_record(value, BAD_ANSWER)?;
    if body.keys().all(|key| allowed.contains(&key)) { Ok(body) } else { invalid(BAD_ANSWER) }
}

fn optional_id(value: Option<&Value>) -> Result<Option<String>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        value => Ok(Some(parse_row_id(value)?.to_owned())),
    }
}

pub fn parse_review_create(value: &Value) -> Result<ReviewItemCreate> {
    let body = record(value, &["kind", "source", "subjectId"])?;
    let Some(kind) = body.get("kind").and_then(Value::as_str).and_then(ReviewKind::parse) else { return invalid(BAD_ANSWER) };
    let source = match body.get("source") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) if !has_control_character(text) && js::code_points(text) <= MAX_SOURCE_LENGTH => Some(text.clone()),
        Some(_) => return invalid(BAD_ANSWER),
    };
    Ok(ReviewItemCreate { kind, source, subject_id: optional_id(body.get("subjectId"))? })
}

pub fn parse_review_subject(value: &Value) -> Result<Option<String>> {
    let body = record(value, &["subjectId"])?;
    if body.is_empty() { invalid(BAD_ANSWER) } else { optional_id(body.get("subjectId")) }
}

pub fn parse_library_patch(value: &Value) -> Result<ReviewLibraryPatch> {
    let body = record(value, &["ladder", "dailyCap"])?;
    if body.is_empty() {
        return invalid(BAD_ANSWER);
    }
    let ladder = body.get("ladder").map(parse_ladder).transpose()?;
    let daily_cap =
        body.get("dailyCap").map(|cap| whole(cap, MAX_DAILY_CAP).map_or_else(|| invalid("Invalid daily cap"), Ok)).transpose()?;
    Ok(ReviewLibraryPatch { ladder, daily_cap })
}

pub fn parse_answer(value: &Value) -> Result<ReviewAnswer> {
    let body = record(value, &["sessionId", "result", "causeKey"])?;
    let text = |key| body.get(key).and_then(Value::as_str);
    let (Some(session), Some(result)) = (text("sessionId"), text("result").and_then(ReviewResult::parse)) else {
        return invalid(BAD_ANSWER);
    };
    let cause_key = match body.get("causeKey") {
        None | Some(Value::Null) => None,
        Some(cause) => Some(cause.as_str().and_then(CauseKey::parse).map_or_else(|| invalid("Invalid cause"), Ok)?),
    };
    if result == ReviewResult::Remember && cause_key.is_some() {
        return invalid("Cause requires forgot");
    }
    Ok(ReviewAnswer { session_id: crate::domain::ids::row_id(session)?.to_owned(), result, cause_key })
}

/// 会话编号和要撤销的记录编号。
pub fn parse_undo(value: &Value) -> Result<(String, String)> {
    let body = read_record(value, BAD_ANSWER)?;
    if ["sessionId", "logId"].iter().any(|key| body.get(key).and_then(Value::as_str).is_none()) {
        return invalid(BAD_ANSWER);
    }
    Ok((parse_row_id(body.get("sessionId"))?.to_owned(), parse_row_id(body.get("logId"))?.to_owned()))
}

/// 新条目和忘记的条目都从第一级开始，明天到期。
pub fn schedule_open(ladder: &[i64], today: &str) -> Result<Schedule> {
    let interval_days = ladder.first().copied().map_or_else(|| invalid("Invalid ladder"), Ok)?;
    Ok(Schedule { interval_days, due_on: Some(add_taipei_days(today, 1)?) })
}

/// 记得就升一级，没有更高一级时算掌握。
pub fn schedule_remember(interval_days: i64, ladder: &[i64], today: &str) -> Result<Schedule> {
    match ladder.iter().copied().find(|step| *step > interval_days) {
        None => Ok(Schedule { interval_days, due_on: None }),
        Some(next) => Ok(Schedule { interval_days: next, due_on: Some(add_taipei_days(today, next)?) }),
    }
}

/// 今天该复习的，先到期的在前。
pub fn due_items(items: Vec<ReviewItem>, today: &str) -> Result<Vec<ReviewItem>> {
    let today = day_number(today)?;
    let mut due = Vec::new();
    for item in items.into_iter().filter(|item| !item.trashed) {
        if let Some(day) = item.schedule.due_on.as_deref().map(day_number).transpose()?.filter(|day| *day <= today) {
            due.push((day, item));
        }
    }
    due.sort_by(|(left_day, left), (right_day, right)| {
        left_day.cmp(right_day).then(left.created_at.cmp(&right.created_at)).then_with(|| left.id.cmp(&right.id))
    });
    Ok(due.into_iter().map(|(_, item)| item).collect())
}

/// 当天的名额减去已经答过的次数，剩下的顺延。
pub fn take_queue(items: Vec<ReviewItem>, today: &str, daily_cap: i64, answered: usize) -> Result<ReviewQueue> {
    let mut due = due_items(items, today)?;
    let room = usize::try_from(daily_cap).unwrap_or(0).saturating_sub(answered);
    let deferred_count = due.len().saturating_sub(room);
    due.truncate(room);
    Ok(ReviewQueue { items: due, deferred_count })
}

fn activity(logs: &[ReviewLog], today: &str) -> Vec<ActivityDay> {
    let mut days: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
    for log in logs.iter().filter(|log| log.taipei_on.as_str() <= today) {
        let (remember, forgot) = days.entry(&log.taipei_on).or_default();
        *(if log.result == ReviewResult::Remember { remember } else { forgot }) += 1;
    }
    days.into_iter().map(|(date, (remember, forgot))| ActivityDay { date: date.to_owned(), remember, forgot }).collect()
}

fn streaks(logs: &[ReviewLog], today: &str) -> Result<Streaks> {
    let days: BTreeSet<&str> = logs.iter().map(|log| log.taipei_on.as_str()).filter(|day| *day <= today).collect();
    let mut out = Streaks::default();
    let (mut run, mut expected) = (0, None);
    for day in &days {
        run = if expected.as_deref() == Some(*day) { run + 1 } else { 1 };
        out.longest = out.longest.max(run);
        expected = Some(add_taipei_days(day, 1)?);
    }
    // 今天还没复习时，从昨天往回数。
    let mut cursor = if days.contains(today) { today.to_owned() } else { add_taipei_days(today, -1)? };
    while days.contains(cursor.as_str()) {
        out.current += 1;
        cursor = add_taipei_days(&cursor, -1)?;
    }
    Ok(out)
}

fn due_by_subject(items: Vec<ReviewItem>, today: &str) -> Result<Vec<SubjectDue>> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut bare = 0;
    for item in due_items(items, today)? {
        match item.subject_id {
            Some(id) => *counts.entry(id).or_default() += 1,
            None => bare += 1,
        }
    }
    let mut out: Vec<_> = counts.into_iter().map(|(id, due)| SubjectDue { subject_id: Some(id), due }).collect();
    if bare > 0 {
        out.push(SubjectDue { subject_id: None, due: bare });
    }
    Ok(out)
}

fn cause_groups(logs: &[ReviewLog]) -> Vec<CauseGroup> {
    let causes = CauseKey::ALL.iter().map(|key| (Some(*key), key.as_str(), key.label()));
    causes
        .chain([(None, UNFILLED_CAUSE_KEY, UNFILLED_CAUSE_LABEL)])
        .map(|(cause, key, label)| {
            let count = logs.iter().filter(|log| log.result == ReviewResult::Forgot && log.cause_key == cause).count();
            CauseGroup { key, label, count }
        })
        .filter(|group| group.count > 0)
        .collect()
}

pub fn summarize(items: Vec<ReviewItem>, logs: &[ReviewLog], today: &str) -> Result<ReviewSummary> {
    Ok(ReviewSummary {
        activity: activity(logs, today),
        streaks: streaks(logs, today)?,
        due_by_subject: due_by_subject(items, today)?,
        cause_groups: cause_groups(logs),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fields_keep_the_order_of_the_original_answers() {
        let view = js::to_json(&library_view(DEFAULT_LADDER.to_vec(), DEFAULT_DAILY_CAP, 0).unwrap());
        assert!(
            view.contains(
                r#""causeLabels":{"forgot":"想不起来","confused":"记混了","incomplete":"记不全","other":"其他","unfilled":"未填"}"#
            ),
            "{view}"
        );
        let schedule = js::to_json(&Schedule { interval_days: 1, due_on: None });
        assert_eq!(schedule, r#"{"intervalDays":1,"status":"mastered","dueOn":null}"#);
    }
}
