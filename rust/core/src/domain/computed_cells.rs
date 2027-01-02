//! 整张表的关联、汇总和公式。每条公式只解析一次，按依赖次序逐列算。

use crate::domain::cells::{CellValue, ComputedRow, PublicCell, RelationLink};
use crate::domain::database_rows::LoadedRow;
use crate::domain::dates::today_taipei;
use crate::domain::formula::{Scope, eval, join_names, public_value};
use crate::domain::formula_syntax::{Ast, STORED_FORMULA_LIMIT, parse_source};
use crate::domain::formula_values::{FormulaErrorCode, TYPE_ERROR, Value};
use crate::domain::properties::{DatabaseProperty, PropertyType, RollupConfig, RollupFn};
use crate::error::Result;
use crate::js;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

pub const MAX_FORMULA_HOPS: usize = 8;

pub struct FormulaDatabase<'a> {
    pub id: &'a str,
    pub properties: &'a [DatabaseProperty],
    pub rows: &'a [LoadedRow],
}

/// 没删掉、还在某张表里的页面。关联只认这些。
#[derive(Debug, Clone, PartialEq)]
pub struct LinkedPage {
    pub title: String,
    pub database_id: String,
}

const MISSING: Value<'static> = Value::Error(FormulaErrorCode::Missing);
const CYCLE: Value<'static> = Value::Error(FormulaErrorCode::Cycle);

/// 从 `start` 沿依赖走，绕回自己或超过层数上限都算成环。
pub fn formula_has_cycle(start: &str, deps: &HashMap<String, Vec<String>>) -> bool {
    // false 表示还在当前路径上，true 表示整棵走完了。
    fn walk<'a>(id: &'a str, depth: usize, deps: &'a HashMap<String, Vec<String>>, done: &mut HashMap<&'a str, bool>) -> bool {
        if depth > MAX_FORMULA_HOPS {
            return true;
        }
        if let Some(&finished) = done.get(id) {
            return !finished;
        }
        done.insert(id, false);
        if deps.get(id).into_iter().flatten().any(|next| walk(next, depth + 1, deps, done)) {
            return true;
        }
        done.insert(id, true);
        false
    }
    walk(start, 0, deps, &mut HashMap::new())
}

struct Column<'a> {
    property: &'a DatabaseProperty,
    database: usize,
}

impl Column<'_> {
    fn computed(&self) -> bool {
        matches!(self.property.kind(), PropertyType::Formula | PropertyType::Rollup)
    }
}

#[derive(Clone, Copy)]
struct RowAt {
    database: usize,
    row: usize,
}

/// 全部表的列和行，按编号查位置。
struct Tables<'a> {
    databases: &'a [FormulaDatabase<'a>],
    live: &'a HashMap<String, LinkedPage>,
    columns: Vec<Column<'a>>,
    column_of: HashMap<&'a str, usize>,
    row_of: HashMap<&'a str, RowAt>,
}

impl<'a> Tables<'a> {
    fn new(databases: &'a [FormulaDatabase<'a>], live: &'a HashMap<String, LinkedPage>) -> Self {
        let columns: Vec<_> = databases
            .iter()
            .enumerate()
            .flat_map(|(database, table)| table.properties.iter().map(move |property| Column { property, database }))
            .collect();
        let column_of = columns.iter().enumerate().map(|(index, column)| (column.property.id.as_str(), index)).collect();
        let row_of = databases
            .iter()
            .enumerate()
            .flat_map(|(database, table)| table.rows.iter().enumerate().map(move |(row, item)| (item.id.as_str(), RowAt { database, row })))
            .collect();
        Self { databases, live, columns, column_of, row_of }
    }

    fn row(&self, at: RowAt) -> Option<&'a LoadedRow> {
        self.databases.get(at.database)?.rows.get(at.row)
    }

    /// 这一列依赖的公式列和汇总列。
    fn dependencies(&self, column: &Column<'a>, formula: Option<&Ast>) -> Vec<usize> {
        let ids = match column.property.kind() {
            PropertyType::Formula => formula.map_or_else(Vec::new, Ast::prop_ids),
            PropertyType::Rollup => {
                column.property.config.rollup().and_then(|rollup| rollup.target_property_id.as_deref()).into_iter().collect()
            }
            _ => Vec::new(),
        };
        ids.into_iter()
            .filter_map(|id| self.column_of.get(id).copied())
            .filter(|&target| self.columns.get(target).is_some_and(Column::computed))
            .collect()
    }

    /// 关联单元格里还指得到目标表的页面。
    fn links(&self, row: &'a LoadedRow, property: &'a DatabaseProperty) -> impl Iterator<Item = (&'a str, &'a str)> {
        let target = property.config.relation().map(|relation| relation.target_database_id.as_str());
        let pages = match row.cells.get(&property.id) {
            Some(CellValue::Relation(pages)) => pages.as_slice(),
            _ => &[],
        };
        let live = self.live;
        pages.iter().filter_map(move |id| {
            let page = live.get(id).filter(|page| Some(page.database_id.as_str()) == target)?;
            Some((id.as_str(), page.title.as_str()))
        })
    }

    /// 存下的列（不含公式和汇总）在公式里的值。
    fn stored_value(&self, row: &'a LoadedRow, property: &'a DatabaseProperty) -> Value<'a> {
        use PropertyType as Kind;
        let cell = row.cells.get(&property.id);
        let name = |id: &str| property.option(id).map(|option| option.name.as_str());
        match (property.kind(), cell) {
            (Kind::CreatedTime, _) => Value::Text(Cow::Borrowed(&row.created_at)),
            (Kind::EditedTime, _) => Value::Text(Cow::Borrowed(&row.updated_at)),
            (Kind::Checkbox, cell) => Value::Bool(matches!(cell, Some(CellValue::Checkbox(true)))),
            (Kind::Text | Kind::Url | Kind::Email | Kind::Phone, Some(CellValue::Text(text))) => Value::Text(Cow::Borrowed(text)),
            (Kind::Number, Some(CellValue::Number(number))) => Value::Number(*number),
            (Kind::Date, Some(CellValue::Date(date))) => Value::Date(Cow::Borrowed(date)),
            (Kind::Select | Kind::Status, Some(CellValue::Option(id))) => join_names(name(id)),
            (Kind::MultiSelect, Some(CellValue::Options(ids))) => join_names(ids.iter().filter_map(|id| name(id))),
            (Kind::File, Some(CellValue::File { name: Some(name), .. })) if !name.is_empty() => Value::Text(Cow::Borrowed(name)),
            (Kind::Relation, _) => join_names(self.links(row, property).map(|(_, title)| title)),
            _ => Value::Empty,
        }
    }
}

/// 算出来的公式列和汇总列。还没算到的格子读作缺失。
struct Computed<'a> {
    tables: &'a Tables<'a>,
    cycles: Vec<bool>,
    values: Vec<Vec<Value<'a>>>,
    today: &'a str,
}

impl<'a> Computed<'a> {
    fn read(&self, at: RowAt, index: usize) -> Value<'a> {
        let Some(column) = self.tables.columns.get(index) else { return MISSING };
        if !column.computed() {
            return self.tables.row(at).map_or(MISSING, |row| self.tables.stored_value(row, column.property));
        }
        if self.cycles.get(index) == Some(&true) {
            return CYCLE;
        }
        let value = self.values.get(index).filter(|_| column.database == at.database).and_then(|values| values.get(at.row));
        value.cloned().unwrap_or(MISSING)
    }

    fn rollup(&self, at: RowAt, config: &RollupConfig) -> Value<'a> {
        let tables = self.tables;
        let column = |id: &str| tables.column_of.get(id).copied();
        let relation = column(&config.relation_property_id)
            .and_then(|index| tables.columns.get(index))
            .and_then(|column| column.property.config.relation());
        let (Some(relation), Some(row)) = (relation, tables.row(at)) else { return MISSING };
        let pages = match row.cells.get(&config.relation_property_id) {
            Some(CellValue::Relation(pages)) => pages.as_slice(),
            Some(_) => return MISSING,
            None => &[],
        };
        let linked = pages
            .iter()
            .filter_map(|id| tables.row_of.get(id.as_str()).copied())
            .filter(|at| tables.databases.get(at.database).is_some_and(|table| table.id == relation.target_database_id));
        if config.function == RollupFn::Count {
            return Value::Number(linked.count() as f64);
        }
        let Some(target) = config.target_property_id.as_deref().and_then(column) else { return MISSING };
        let values: Vec<_> = linked.map(|at| self.read(at, target)).collect();
        if let Some(error) = values.iter().find(|value| matches!(value, Value::Error(_))) {
            return error.clone();
        }
        match config.function {
            RollupFn::Count => Value::Number(values.len() as f64),
            RollupFn::Percent if values.is_empty() => Value::Empty,
            RollupFn::Percent => {
                let checkbox = tables.columns.get(target).is_some_and(|column| column.property.kind() == PropertyType::Checkbox);
                let hits = values.iter().filter(|value| match value {
                    Value::Bool(flag) if checkbox => *flag,
                    _ if checkbox => false,
                    Value::Empty => false,
                    Value::Text(text) => !text.is_empty(),
                    _ => true,
                });
                Value::Number(js::math_round(hits.count() as f64 / values.len() as f64 * 100.0))
            }
            RollupFn::Sum | RollupFn::Average => {
                let mut total = 0.0;
                let mut count = 0_usize;
                for value in &values {
                    match value {
                        Value::Number(number) => {
                            total += number;
                            count += 1;
                        }
                        Value::Empty => {}
                        _ => return TYPE_ERROR,
                    }
                }
                match config.function {
                    RollupFn::Sum => Value::Number(total),
                    _ if count == 0 => Value::Empty,
                    _ => Value::Number(total / count as f64),
                }
            }
            RollupFn::Min | RollupFn::Max => extreme(values, config.function == RollupFn::Max),
        }
    }
}

/// 最小或最大的一个。只比数字和日期，两种不能混。
fn extreme(values: Vec<Value<'_>>, largest: bool) -> Value<'_> {
    let mut present = values.into_iter().filter(|value| !matches!(value, Value::Empty));
    let Some(mut best) = present.next() else { return Value::Empty };
    if !matches!(best, Value::Number(_) | Value::Date(_)) {
        return TYPE_ERROR;
    }
    for value in present {
        let smaller = match (&value, &best) {
            (Value::Number(next), Value::Number(best)) => next < best,
            (Value::Date(next), Value::Date(best)) => js::compare(next, best).is_lt(),
            _ => return TYPE_ERROR,
        };
        if smaller != largest {
            best = value;
        }
    }
    best
}

struct RowScope<'s, 'a> {
    computed: &'s Computed<'a>,
    at: RowAt,
}

impl<'a> Scope<'a> for RowScope<'_, 'a> {
    fn property(&self, id: &str) -> Value<'a> {
        let tables = self.computed.tables;
        let local = |&index: &usize| tables.columns.get(index).is_some_and(|column| column.database == self.at.database);
        tables.column_of.get(id).copied().filter(local).map_or(MISSING, |index| self.computed.read(self.at, index))
    }

    fn column(&self, index: usize) -> Value<'a> {
        self.computed.read(self.at, index)
    }

    fn today(&self) -> &'a str {
        self.computed.today
    }
}

/// 在环上、或依赖链超过层数上限的列。
fn cycle_columns(deps: &[Option<Vec<usize>>]) -> Vec<bool> {
    struct Walk<'d> {
        deps: &'d [Option<Vec<usize>>],
        seen: Vec<bool>,
        path: Vec<usize>,
        cycles: Vec<bool>,
    }
    impl Walk<'_> {
        fn visit(&mut self, index: usize) {
            let deps = self.deps;
            if let Some(seen) = self.seen.get_mut(index) {
                *seen = true;
            }
            self.path.push(index);
            if self.path.len() - 1 > MAX_FORMULA_HOPS {
                self.mark(index);
            }
            for &next in deps.get(index).into_iter().flatten().flatten() {
                if let Some(from) = self.path.iter().position(|&node| node == next) {
                    for at in from..self.path.len() {
                        if let Some(&node) = self.path.get(at) {
                            self.mark(node);
                        }
                    }
                } else if self.seen.get(next) == Some(&false) {
                    self.visit(next);
                }
            }
            self.path.pop();
        }

        fn mark(&mut self, index: usize) {
            if let Some(cycle) = self.cycles.get_mut(index) {
                *cycle = true;
            }
        }
    }
    let mut walk = Walk { deps, seen: vec![false; deps.len()], path: Vec::new(), cycles: vec![false; deps.len()] };
    for (index, edges) in deps.iter().enumerate() {
        if edges.is_some() && walk.seen.get(index) == Some(&false) {
            walk.visit(index);
        }
    }
    walk.cycles
}

/// 先算被依赖的列。成环的列不用算。
fn evaluation_order(deps: &[Option<Vec<usize>>], cycles: &[bool]) -> Vec<usize> {
    fn visit(index: usize, deps: &[Option<Vec<usize>>], cycles: &[bool], seen: &mut [bool], order: &mut Vec<usize>) {
        if cycles.get(index) != Some(&false) {
            return;
        }
        match seen.get_mut(index) {
            Some(seen) if !*seen => *seen = true,
            _ => return,
        }
        let Some(Some(edges)) = deps.get(index) else { return };
        for &next in edges {
            visit(next, deps, cycles, seen, order);
        }
        order.push(index);
    }
    let mut seen = vec![false; deps.len()];
    let mut order = Vec::new();
    for index in 0..deps.len() {
        visit(index, deps, cycles, &mut seen, &mut order);
    }
    order
}

/// 每张表每一行的关联、汇总和公式列。`hop_cycles` 是读表时已经发现层数超限的列。
pub fn project_computed_cells<'a>(
    databases: &'a [FormulaDatabase<'a>],
    live: &'a HashMap<String, LinkedPage>,
    now_ms: i64,
    hop_cycles: &HashSet<String>,
) -> Result<HashMap<String, ComputedRow>> {
    let today = today_taipei(now_ms)?;
    let tables = Tables::new(databases, live);
    // 解析失败的公式是 None。
    let mut formulas: Vec<Option<Ast>> = tables
        .columns
        .iter()
        .map(|column| column.property.config.formula().and_then(|formula| parse_source(&formula.source, STORED_FORMULA_LIMIT).ok()))
        .collect();
    let deps: Vec<Option<Vec<usize>>> = tables
        .columns
        .iter()
        .zip(&formulas)
        .map(|(column, formula)| column.computed().then(|| tables.dependencies(column, formula.as_ref())))
        .collect();
    for (formula, column) in formulas.iter_mut().zip(&tables.columns) {
        if let Some(formula) = formula {
            formula.bind(&|id| {
                tables
                    .column_of
                    .get(id)
                    .copied()
                    .filter(|&index| tables.columns.get(index).is_some_and(|it| it.database == column.database))
            });
        }
    }
    let mut cycles = cycle_columns(&deps);
    for &index in hop_cycles.iter().filter_map(|id| tables.column_of.get(id.as_str())) {
        if let Some(cycle) = cycles.get_mut(index) {
            *cycle = true;
        }
    }
    let order = evaluation_order(&deps, &cycles);
    let mut computed = Computed { tables: &tables, values: vec![Vec::new(); cycles.len()], cycles, today: &today };
    for index in order {
        let Some(column) = tables.columns.get(index) else { continue };
        let Some(database) = databases.get(column.database) else { continue };
        let values = (0..database.rows.len())
            .map(|row| {
                let at = RowAt { database: column.database, row };
                if column.property.kind() == PropertyType::Rollup {
                    return column.property.config.rollup().map_or(MISSING, |config| computed.rollup(at, config));
                }
                match formulas.get(index) {
                    Some(Some(formula)) => eval(formula, &RowScope { computed: &computed, at }),
                    _ if column.property.config.formula().is_some() => Value::Error(FormulaErrorCode::Syntax),
                    _ => MISSING,
                }
            })
            .collect();
        if let Some(slot) = computed.values.get_mut(index) {
            *slot = values;
        }
    }

    let mut projected = HashMap::new();
    let mut first_column = 0;
    for (database, table) in databases.iter().enumerate() {
        for (row, item) in table.rows.iter().enumerate() {
            let mut cells = ComputedRow::new();
            for (index, property) in (first_column..).zip(table.properties) {
                let cell = match property.kind() {
                    PropertyType::Relation => Some(PublicCell::Links(
                        tables.links(item, property).map(|(id, title)| RelationLink { page_id: id.into(), title: title.into() }).collect(),
                    )),
                    PropertyType::Formula | PropertyType::Rollup => public_value(computed.read(RowAt { database, row }, index)),
                    _ => continue,
                };
                cells.insert(property.id.clone(), cell);
            }
            projected.insert(item.id.clone(), cells);
        }
        first_column += table.properties.len();
    }
    Ok(projected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::cells::{RowCells, cell_from_json};
    use crate::domain::properties::PropertyConfig;
    use crate::domain::table_cases::{list, load, text};
    use crate::js::{Value as Json, parse_json, to_json};

    struct Table {
        id: String,
        properties: Vec<DatabaseProperty>,
        rows: Vec<LoadedRow>,
    }

    fn items(value: &Json) -> &[Json] {
        value.as_array().unwrap()
    }

    fn at(value: &Json, index: usize) -> &Json {
        &items(value)[index]
    }

    fn string(value: &Json) -> String {
        value.as_str().unwrap().to_owned()
    }

    fn property(spec: &Json) -> DatabaseProperty {
        let id = string(at(spec, 0));
        let kind = PropertyType::parse(at(spec, 1).as_str().unwrap()).unwrap();
        DatabaseProperty { name: id.clone(), id, config: PropertyConfig::read(kind, at(spec, 2)) }
    }

    fn row(spec: &Json, properties: &[DatabaseProperty]) -> LoadedRow {
        let id = string(at(spec, 0));
        let cells: RowCells = at(spec, 1)
            .as_object()
            .unwrap()
            .iter()
            .filter_map(|(property_id, json)| {
                let kind = properties.iter().find(|property| property.id == *property_id).unwrap().kind();
                let mut cell = cell_from_json(kind, json.as_str().unwrap())?;
                if let CellValue::File { file_id, name } = &mut cell {
                    *name = match file_id.as_str() {
                        "f0" => None,
                        "f1" => Some(String::new()),
                        other => Some(format!("{other}.pdf")),
                    };
                }
                Some((property_id.to_string(), cell))
            })
            .collect();
        let stamp = |month: &str| format!("2026-{month}-0{}T00:00:00.000Z", id.len() % 9 + 1);
        let (created_at, updated_at) = (stamp("01"), stamp("02"));
        LoadedRow { title: id.clone(), sort_key: String::new(), created_at, updated_at, created_at_ms: 0, updated_at_ms: 0, cells, id }
    }

    #[test]
    fn computes_tables_like_the_recorded_cases() {
        let cases = load(include_str!("computed_cells_cases.json"));
        let now = cases.get("now").and_then(Json::as_f64).unwrap() as i64;
        for case in list(&cases, "tables") {
            let tables: Vec<Table> = list(case, "databases")
                .iter()
                .map(|spec| {
                    let properties: Vec<_> = items(at(spec, 1)).iter().map(property).collect();
                    let rows = items(at(spec, 2)).iter().map(|spec| row(spec, &properties)).collect();
                    Table { id: string(at(spec, 0)), properties, rows }
                })
                .collect();
            let databases: Vec<_> =
                tables.iter().map(|table| FormulaDatabase { id: &table.id, properties: &table.properties, rows: &table.rows }).collect();
            let live = case
                .get("live")
                .and_then(Json::as_object)
                .unwrap()
                .iter()
                .map(|(id, page)| (id.to_string(), LinkedPage { title: string(at(page, 0)), database_id: string(at(page, 1)) }))
                .collect();
            let hops = list(case, "hops").iter().map(string).collect();
            let got = project_computed_cells(&databases, &live, now, &hops).unwrap();
            assert_eq!(parse_json(&to_json(&got)).unwrap(), parse_json(text(case, "ok")).unwrap(), "{}", to_json(case));
        }
    }

    #[test]
    fn detects_cycles_like_the_recorded_cases() {
        let cases = load(include_str!("computed_cells_cases.json"));
        for case in list(&cases, "graphs") {
            let deps = at(case, 1)
                .as_object()
                .unwrap()
                .iter()
                .map(|(id, next)| (id.to_string(), items(next).iter().map(string).collect()))
                .collect();
            assert_eq!(Some(formula_has_cycle(at(case, 0).as_str().unwrap(), &deps)), at(case, 2).as_bool(), "{}", to_json(case));
        }
    }
}
