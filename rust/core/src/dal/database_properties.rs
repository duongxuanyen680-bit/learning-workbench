//! 表格的列：加列、改列和删列。

use super::database_rows::write_links;
use super::databases::{property_rows, show_formulas, stored_view, touch_host, visible_database};
use super::db::{Bind, Statement, marks};
use super::{BIND_CHUNK, ROLLBACK_IF_UNCHANGED, User, parse_id_list};
use crate::binds;
use crate::domain::cells::MAX_RELATION_LINKS;
use crate::domain::computed_cells::{MAX_FORMULA_HOPS, formula_has_cycle};
use crate::domain::formula_syntax::{compile_formula, formula_prop_ids};
use crate::domain::ids::is_row_id;
use crate::domain::properties::{
    DatabaseProperty, FormulaConfig, LinkPatch, MAX_PROPERTIES, NewProperty, OptionDraft, PropertyConfig, PropertyCreate, PropertyPatch,
    PropertyType, PublicOption, RelationConfig, RollupConfig, RollupFn,
};
use crate::domain::sort_key::sort_key_between;
use crate::domain::views::{view_json, view_without_property};
use crate::error::{AppError, Result, invalid, refusals};
use crate::js::{self, Value};
use std::collections::{HashMap, HashSet};

const BAD_OPTIONS: &str = "Invalid property options";

fn refused() -> AppError {
    AppError::validation(refusals::PROPERTY)
}

/// 新选项给一个编号。带着编号的必须是这一列原有的选项。
fn public_options(drafts: &[OptionDraft], existing: &[PublicOption]) -> Result<Vec<PublicOption>> {
    let mut seen = HashSet::new();
    drafts
        .iter()
        .map(|draft| {
            let id = match &draft.id {
                Some(id) if existing.iter().all(|option| option.id != *id) => return invalid(BAD_OPTIONS),
                Some(id) => id.clone(),
                None => js::random_uuid(),
            };
            if !seen.insert(id.clone()) {
                return invalid(BAD_OPTIONS);
            }
            Ok(PublicOption { id, name: draft.name.clone(), group: draft.group })
        })
        .collect()
}

/// 表里还能再加一列。
fn assert_room(user: &User, database_id: &str) -> Result<()> {
    let count = user.db.first(
        "SELECT COUNT(*) AS n FROM database_properties WHERE user_id = ? AND database_id = ?",
        binds![user.id, database_id],
        |row| row.int("n"),
    )?;
    if count.is_some_and(|count| usize::try_from(count).is_ok_and(|count| count >= MAX_PROPERTIES)) {
        return invalid("Property limit reached");
    }
    Ok(())
}

/// 把一列加到表的末尾。
fn append_column(user: &User, database_id: &str, property: &DatabaseProperty) -> Result<[Statement; 2]> {
    let tail = user.db.first(
        "SELECT sort_key FROM database_properties WHERE user_id = ? AND database_id = ? ORDER BY sort_key DESC LIMIT 1",
        binds![user.id, database_id],
        |row| row.text("sort_key"),
    )?;
    Ok([
        Statement::new(
            "INSERT INTO database_properties (user_id, id, database_id, type, name, config_json, sort_key) VALUES (?, ?, ?, ?, ?, ?, ?)",
            binds![
                user.id,
                property.id,
                database_id,
                property.kind().as_str(),
                property.name,
                property.config.stored_json(),
                sort_key_between(tail.as_deref(), None)?
            ],
        ),
        Statement::new(ROLLBACK_IF_UNCHANGED, Vec::new()),
    ])
}

fn rewrite_column(user: &User, database_id: &str, property: &DatabaseProperty) -> Statement {
    Statement::new(
        "UPDATE database_properties SET name = ?, config_json = ? WHERE user_id = ? AND id = ? AND database_id = ?",
        binds![property.name, property.config.stored_json(), user.id, property.id, database_id],
    )
}

/// 双向关联拆开时，把另一头的那一列改成单向。没有另一列或它已经不在时为 None。
fn unlink_reverse(user: &User, property_id: &str, relation: &RelationConfig) -> Result<Option<Statement>> {
    let Some(reverse_id) = relation.reverse_property_id.as_deref().filter(|&id| id != property_id) else { return Ok(None) };
    let columns = property_rows(user, &relation.target_database_id)?;
    Ok(columns.into_iter().find(|column| column.id == reverse_id).and_then(|mut reverse| {
        let PropertyConfig::Relation(Some(config)) = &mut reverse.config else { return None };
        config.two_way = false;
        config.reverse_property_id = None;
        Some(rewrite_column(user, &relation.target_database_id, &reverse))
    }))
}

/// 公式里按列名引用。重名的名字指不到任何一列。
fn column_named<'a>(properties: &'a [DatabaseProperty], id: &'a str, name: &'a str) -> impl Fn(&str) -> Option<String> + 'a {
    move |label| {
        let others = properties.iter().filter(|it| it.id != id).map(|it| (it.name.as_str(), it.id.as_str()));
        let mut found = others.chain([(name, id)]).filter(|(name, _)| *name == label);
        let (_, first) = found.next()?;
        found.next().is_none().then(|| first.to_owned())
    }
}

/// 从改动的那一列出发能走到的公式列和汇总列。汇总会走到别的表，用到时才读。
struct Dependencies<'u, 'a> {
    user: &'u User<'a>,
    tables: Vec<(String, Vec<DatabaseProperty>)>,
    edges: HashMap<String, Vec<String>>,
}

impl Dependencies<'_, '_> {
    fn columns(&mut self, database_id: &str) -> Result<&[DatabaseProperty]> {
        let at = match self.tables.iter().position(|(id, _)| id == database_id) {
            Some(at) => at,
            None => {
                self.tables.push((database_id.to_owned(), property_rows(self.user, database_id)?));
                self.tables.len() - 1
            }
        };
        Ok(self.tables.get(at).map_or(&[], |(_, columns)| columns))
    }

    /// 这一列直接依赖的公式列和汇总列。
    fn direct(&mut self, database_id: &str, property_id: &str) -> Result<Vec<String>> {
        let computed = |columns: &[DatabaseProperty], id: &str| {
            columns.iter().any(|it| it.id == id && matches!(it.kind(), PropertyType::Formula | PropertyType::Rollup))
        };
        let local = self.columns(database_id)?;
        let (relation_id, target_id) = match local.iter().find(|it| it.id == property_id).map(|it| &it.config) {
            Some(PropertyConfig::Formula(Some(formula))) => {
                return Ok(formula_prop_ids(&formula.source).into_iter().filter(|id| computed(local, id)).collect());
            }
            Some(PropertyConfig::Rollup(Some(RollupConfig { relation_property_id, target_property_id: Some(target), .. }))) => {
                (relation_property_id, target.clone())
            }
            _ => return Ok(Vec::new()),
        };
        let relation = local.iter().find(|it| it.id == *relation_id).and_then(|it| it.config.relation());
        let Some(target_database) = relation.map(|relation| relation.target_database_id.clone()) else { return Ok(Vec::new()) };
        let found = computed(self.columns(&target_database)?, &target_id);
        Ok(if found { vec![target_id] } else { Vec::new() })
    }

    fn fill(&mut self, database_id: &str, property_id: &str, depth: usize) -> Result<()> {
        if self.edges.contains_key(property_id) {
            return Ok(());
        }
        let next = self.direct(database_id, property_id)?;
        self.edges.insert(property_id.to_owned(), next.clone());
        if depth >= MAX_FORMULA_HOPS {
            return Ok(());
        }
        for id in next {
            let has = |(_, columns): &&(String, Vec<DatabaseProperty>)| columns.iter().any(|it| it.id == id);
            let owner = self.tables.iter().filter(has).find(|(table, _)| table == database_id).or_else(|| self.tables.iter().find(has));
            if let Some(owner) = owner.map(|(table, _)| table.clone()) {
                self.fill(&owner, &id, depth + 1)?;
            }
        }
        Ok(())
    }
}

fn assert_no_cycle(user: &User, database_id: &str, changed: &DatabaseProperty, locals: &[DatabaseProperty]) -> Result<()> {
    let mut columns = locals.to_vec();
    match columns.iter_mut().find(|it| it.id == changed.id) {
        Some(column) => column.clone_from(changed),
        None => columns.push(changed.clone()),
    }
    let mut dependencies = Dependencies { user, tables: vec![(database_id.to_owned(), columns)], edges: HashMap::new() };
    dependencies.fill(database_id, &changed.id, 0)?;
    if formula_has_cycle(&changed.id, &dependencies.edges) {
        return invalid(refusals::FORMULA_CYCLE);
    }
    Ok(())
}

/// 汇总要经过本表的关联列，求和与平均只收数字，最小和最大还收日期。
fn assert_rollup(user: &User, database_id: &str, properties: &[DatabaseProperty], rollup: &RollupConfig) -> Result<()> {
    let relation = properties.iter().find(|it| it.id == rollup.relation_property_id).and_then(|it| it.config.relation());
    let relation = relation.ok_or_else(refused)?;
    if rollup.function == RollupFn::Count {
        return Ok(());
    }
    let other;
    let targets = if relation.target_database_id == database_id {
        properties
    } else {
        other = property_rows(user, &relation.target_database_id)?;
        &other
    };
    let target = targets.iter().find(|it| Some(&it.id) == rollup.target_property_id.as_ref()).ok_or_else(refused)?;
    let numeric = matches!(target.kind(), PropertyType::Number | PropertyType::Formula | PropertyType::Rollup);
    let accepted = match rollup.function {
        RollupFn::Sum | RollupFn::Average => numeric,
        RollupFn::Min | RollupFn::Max => numeric || target.kind() == PropertyType::Date,
        RollupFn::Count | RollupFn::Percent => true,
    };
    if accepted { Ok(()) } else { Err(refused()) }
}

/// 单向关联改成双向时，按已经填好的关联写出另一头。两头是同一列时并进原有的值。
fn mirror_links(user: &User, database_id: &str, property_id: &str, target_database_id: &str, reverse_id: &str) -> Result<Vec<Statement>> {
    let stored = user.db.all(
        "SELECT page_properties.page_id AS page_id, page_properties.value_json AS value_json FROM page_properties
         JOIN pages ON pages.user_id = page_properties.user_id AND pages.id = page_properties.page_id
           AND pages.database_id = ? AND pages.deleted_at IS NULL
         WHERE page_properties.user_id = ? AND page_properties.property_id = ?",
        binds![database_id, user.id, property_id],
        |row| Ok((row.text("page_id")?, parse_id_list(row.str("value_json")?))),
    )?;
    let mut incoming: HashMap<&str, Vec<&str>> = HashMap::new();
    for (page, links) in &stored {
        for target in links.iter().filter(|id| is_row_id(id)) {
            let sources = incoming.entry(target).or_default();
            if !sources.contains(&page.as_str()) {
                sources.push(page);
            }
        }
    }
    let wanted: Vec<&str> = incoming.keys().copied().collect();
    let mut valid = HashSet::new();
    for chunk in wanted.chunks(BIND_CHUNK) {
        let mut binds = binds![user.id, target_database_id];
        binds.extend(chunk.iter().map(Bind::bind));
        let sql = format!("SELECT id FROM pages WHERE user_id = ? AND database_id = ? AND id IN ({})", marks(chunk.len()));
        valid.extend(user.db.all(&sql, binds, |row| row.text("id"))?);
    }
    let existing: HashMap<&str, &[String]> = if reverse_id == property_id {
        stored.iter().map(|(page, links)| (page.as_str(), links.as_slice())).collect()
    } else {
        HashMap::new()
    };
    let mut writes = Vec::new();
    for (target, sources) in incoming.into_iter().filter(|(target, _)| valid.contains(*target)) {
        let prior = existing.get(target).copied().unwrap_or_default();
        let mut list = prior.to_vec();
        for source in sources {
            if !list.iter().any(|id| id == source) {
                list.push(source.to_owned());
            }
        }
        if reverse_id == property_id && list.len() == prior.len() {
            continue;
        }
        if list.len() > MAX_RELATION_LINKS {
            return invalid("Invalid property value");
        }
        writes.extend(write_links(user, target, reverse_id, &list));
    }
    Ok(writes)
}

/// 删掉选项后从单元格里去掉它们。用过这些选项的页面算改过一次。
fn drop_options(user: &User, property_id: &str, removed: &[&str]) -> Result<Vec<Statement>> {
    if removed.is_empty() {
        return Ok(Vec::new());
    }
    let mut statements: Vec<_> = removed
        .iter()
        .map(|&option| {
            Statement::new(
                "UPDATE pages SET updated_at = ?, version = version + 1
                 WHERE user_id = ? AND id IN (
                   SELECT page_id FROM page_properties WHERE user_id = ? AND property_id = ? AND (
                     value_json = ?
                     OR (json_valid(value_json) AND json_type(value_json) = 'array'
                       AND EXISTS (SELECT 1 FROM json_each(value_json) WHERE json_each.value = ?))))",
                binds![user.now, user.id, user.id, property_id, js::to_json(option), option],
            )
        })
        .collect();
    let cells = user.db.all(
        "SELECT page_id, value_json FROM page_properties WHERE user_id = ? AND property_id = ?",
        binds![user.id, property_id],
        |row| Ok((row.text("page_id")?, js::parse_json(row.str("value_json")?))),
    )?;
    let dropped = |item: &Value| item.as_str().is_some_and(|id| removed.contains(&id));
    for (page, value) in cells {
        let kept: Vec<&Value> = match &value {
            Some(single @ Value::String(_)) if dropped(single) => Vec::new(),
            Some(Value::Array(items)) => {
                let kept: Vec<_> = items.iter().filter(|item| !dropped(item)).collect();
                if kept.len() == items.len() {
                    continue;
                }
                kept
            }
            _ => continue,
        };
        statements.push(if kept.is_empty() {
            Statement::new(
                "DELETE FROM page_properties WHERE user_id = ? AND property_id = ? AND page_id = ?",
                binds![user.id, property_id, page],
            )
        } else {
            Statement::new(
                "UPDATE page_properties SET value_json = ? WHERE user_id = ? AND property_id = ? AND page_id = ?",
                binds![js::to_json(&kept), user.id, property_id, page],
            )
        });
    }
    Ok(statements)
}

/// 返回给页面的那一列，公式换回列名。
fn shown(properties: Vec<DatabaseProperty>, id: &str) -> Option<DatabaseProperty> {
    show_formulas(properties).into_iter().find(|it| it.id == id)
}

pub fn create_property(user: &User, database_id: &str, input: &PropertyCreate) -> Result<Option<DatabaseProperty>> {
    if visible_database(user, database_id)?.is_none() {
        return Ok(None);
    }
    assert_room(user, database_id)?;
    let mut properties = property_rows(user, database_id)?;
    let id = js::random_uuid();
    let name = input.name.clone();
    let mut statements = Vec::new();
    // 另一张表里跟着建了反向列时，那张表也算改过。
    let mut mirrored_in = None;
    let config = match &input.spec {
        NewProperty::Plain { kind, options } => PropertyConfig::new(*kind, public_options(options, &[])?),
        NewProperty::Relation { target_database_id: target, two_way } => {
            if visible_database(user, target)?.is_none() {
                return Ok(None);
            }
            let cross = *two_way && target != database_id;
            if cross {
                assert_room(user, target)?;
            }
            let reverse_id = two_way.then(|| if cross { js::random_uuid() } else { id.clone() });
            if let Some(reverse_id) = reverse_id.as_ref().filter(|_| cross) {
                let back = RelationConfig { target_database_id: database_id.into(), two_way: true, reverse_property_id: Some(id.clone()) };
                let reverse = DatabaseProperty { id: reverse_id.clone(), name: name.clone(), config: PropertyConfig::Relation(Some(back)) };
                statements.extend(append_column(user, target, &reverse)?);
                mirrored_in = Some(target);
            }
            let relation = RelationConfig { target_database_id: target.clone(), two_way: *two_way, reverse_property_id: reverse_id };
            PropertyConfig::Relation(Some(relation))
        }
        NewProperty::Rollup(rollup) => {
            assert_rollup(user, database_id, &properties, rollup)?;
            PropertyConfig::Rollup(Some(rollup.clone()))
        }
        NewProperty::Formula(formula) => {
            let source = compile_formula(&formula.source, column_named(&properties, &id, &name))?;
            PropertyConfig::Formula(Some(FormulaConfig { source }))
        }
    };
    let created = DatabaseProperty { id, name, config };
    if matches!(created.kind(), PropertyType::Formula | PropertyType::Rollup) {
        assert_no_cycle(user, database_id, &created, &properties)?;
    }
    statements.extend(mirrored_in.map(|target| touch_host(user, target)));
    statements.extend(append_column(user, database_id, &created)?);
    statements.push(touch_host(user, database_id));
    user.db.batch(statements)?;
    let id = created.id.clone();
    properties.push(created);
    Ok(shown(properties, &id))
}

pub fn update_property(user: &User, database_id: &str, property_id: &str, patch: &PropertyPatch) -> Result<Option<DatabaseProperty>> {
    if visible_database(user, database_id)?.is_none() {
        return Ok(None);
    }
    let mut properties = property_rows(user, database_id)?;
    let Some(current) = properties.iter().find(|it| it.id == property_id) else { return Ok(None) };
    let mut next = current.clone();
    if let Some(name) = &patch.name {
        next.name.clone_from(name);
    }
    let mut linked = Vec::new();
    match (&patch.link, &current.config) {
        (Some(LinkPatch::Relation { two_way }), PropertyConfig::Relation(Some(relation))) if *two_way != relation.two_way => {
            let target = &relation.target_database_id;
            let reverse_id = if !two_way {
                linked.extend(unlink_reverse(user, property_id, relation)?);
                None
            } else if target == database_id {
                linked.extend(mirror_links(user, database_id, property_id, database_id, property_id)?);
                Some(property_id.to_owned())
            } else {
                if visible_database(user, target)?.is_none() {
                    return Ok(None);
                }
                assert_room(user, target)?;
                let reverse_id = js::random_uuid();
                let mirror = mirror_links(user, database_id, property_id, target, &reverse_id)?;
                let back =
                    RelationConfig { target_database_id: database_id.into(), two_way: true, reverse_property_id: Some(property_id.into()) };
                let config = PropertyConfig::Relation(Some(back));
                let reverse = DatabaseProperty { id: reverse_id.clone(), name: next.name.clone(), config };
                linked.extend(append_column(user, target, &reverse)?);
                linked.extend(mirror);
                Some(reverse_id)
            };
            let relation = RelationConfig { target_database_id: target.clone(), two_way: *two_way, reverse_property_id: reverse_id };
            next.config = PropertyConfig::Relation(Some(relation));
        }
        (Some(LinkPatch::Rollup(rollup)), PropertyConfig::Rollup(_)) => {
            assert_rollup(user, database_id, &properties, rollup)?;
            next.config = PropertyConfig::Rollup(Some(rollup.clone()));
            assert_no_cycle(user, database_id, &next, &properties)?;
        }
        (Some(LinkPatch::Formula(formula)), PropertyConfig::Formula(_)) => {
            let source = compile_formula(&formula.source, column_named(&properties, property_id, &next.name))?;
            next.config = PropertyConfig::Formula(Some(FormulaConfig { source }));
            assert_no_cycle(user, database_id, &next, &properties)?;
        }
        _ => {}
    }
    let mut removed = Vec::new();
    if let Some(drafts) = &patch.options {
        let existing = current.config.options();
        let options = public_options(drafts, existing)?;
        removed = existing.iter().map(|it| it.id.as_str()).filter(|id| options.iter().all(|kept| kept.id != *id)).collect();
        next.config = PropertyConfig::new(current.kind(), options);
    }
    let mut statements = drop_options(user, property_id, &removed)?;
    statements.extend(linked);
    statements.push(rewrite_column(user, database_id, &next));
    statements.push(Statement::new(ROLLBACK_IF_UNCHANGED, Vec::new()));
    user.db.batch(statements)?;
    if let Some(slot) = properties.iter_mut().find(|it| it.id == property_id) {
        *slot = next;
    }
    Ok(shown(properties, property_id))
}

pub fn delete_property(user: &User, database_id: &str, property_id: &str) -> Result<bool> {
    if visible_database(user, database_id)?.is_none() {
        return Ok(false);
    }
    let properties = property_rows(user, database_id)?;
    let Some(current) = properties.iter().find(|it| it.id == property_id) else { return Ok(false) };
    let (view, _) = stored_view(user, database_id, &properties)?;
    let unlinked = match current.config.relation() {
        Some(relation) => unlink_reverse(user, property_id, relation)?,
        None => None,
    };
    let mut statements = vec![
        Statement::new(
            "UPDATE pages SET updated_at = ?, version = version + 1
             WHERE user_id = ? AND id IN (SELECT page_id FROM page_properties WHERE user_id = ? AND property_id = ?)",
            binds![user.now, user.id, user.id, property_id],
        ),
        Statement::new("DELETE FROM page_properties WHERE user_id = ? AND property_id = ?", binds![user.id, property_id]),
        Statement::new(
            "DELETE FROM database_properties WHERE user_id = ? AND id = ? AND database_id = ?",
            binds![user.id, property_id, database_id],
        ),
        Statement::new(ROLLBACK_IF_UNCHANGED, Vec::new()),
        Statement::new(
            "UPDATE database_views SET config_json = ? WHERE user_id = ? AND database_id = ?",
            binds![view_json(&view_without_property(view, property_id)), user.id, database_id],
        ),
    ];
    statements.extend(unlinked);
    user.db.batch(statements)?;
    Ok(true)
}
