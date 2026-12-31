import {
  REFUSALS,
  ValidationError,
  formulaPropIds,
  MAX_FORMULA_HOPS,
  formulaHasCycle,
  ROW_ID_PATTERN,
  MAX_RELATION_LINKS,
  MAX_PROPERTIES,
  propertyConfigJson,
  sortKeyBetween,
  compileFormula,
  viewWithoutProperty,
  viewJson,
  type OptionDraft,
  type PublicOption,
  type UserId,
  type DatabaseProperty,
  type RollupConfig,
  type PropertyCreate,
  type PropertyPatch,
  type UserData,
} from "@workbench/domain";
import { propertyRows, visibleDatabase, showFormulas, storedView } from "./databases";
import { asInt, asText, parseIdList, parseJson, type Row } from "./rows";
import { chunks, BIND_CHUNK, rollbackGuard } from "./statements";

function publicOptions(drafts: readonly OptionDraft[], existing: ReadonlySet<string> | null): PublicOption[] {
  const seen = new Set<string>();
  return drafts.map((draft) => {
    if (draft.id !== null && existing && !existing.has(draft.id)) {
      throw new ValidationError("Invalid property options");
    }
    const id = draft.id ?? crypto.randomUUID();
    if (seen.has(id)) {
      throw new ValidationError("Invalid property options");
    }
    seen.add(id);
    if (draft.group === null) {
      return { id, name: draft.name };
    }
    return { id, name: draft.name, group: draft.group };
  });
}

async function propertyCount(db: D1Database, userId: UserId, databaseId: string): Promise<number> {
  const count = await db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM database_properties
       WHERE user_id = ? AND database_id = ?`,
    )
    .bind(userId, databaseId)
    .first<Row>();
  return asInt(count?.n);
}

async function tailSortKey(db: D1Database, userId: UserId, databaseId: string): Promise<string | null> {
  const tail = await db
    .prepare(
      `SELECT sort_key
       FROM database_properties
       WHERE user_id = ? AND database_id = ?
       ORDER BY sort_key DESC
       LIMIT 1`,
    )
    .bind(userId, databaseId)
    .first<Row>();
  return tail ? asText(tail.sort_key) : null;
}

function insertProperty(db: D1Database, userId: UserId, id: string, databaseId: string, type: string, name: string, config: string, sortKey: string) {
  return db
    .prepare(
      `INSERT INTO database_properties (user_id, id, database_id, type, name, config_json, sort_key)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(userId, id, databaseId, type, name, config, sortKey);
}

function updateProperty(db: D1Database, userId: UserId, databaseId: string, propertyId: string, name: string, config: string) {
  return db
    .prepare(
      `UPDATE database_properties
       SET name = ?, config_json = ?
       WHERE user_id = ? AND id = ? AND database_id = ?`,
    )
    .bind(name, config, userId, propertyId, databaseId);
}

function lookupName(properties: readonly DatabaseProperty[], self: { id: string; name: string }) {
  const names = new Map<string, string | null>();
  for (const property of properties) {
    if (property.id === self.id) {
      continue;
    }
    if (names.has(property.name)) {
      names.set(property.name, null);
    } else {
      names.set(property.name, property.id);
    }
  }
  if (names.has(self.name)) {
    names.set(self.name, null);
  } else {
    names.set(self.name, self.id);
  }
  return (label: string): string | null => {
    if (!names.has(label)) {
      return null;
    }
    return names.get(label) ?? null;
  };
}

async function dependencyEdges(
  db: D1Database,
  userId: UserId,
  databaseId: string,
  property: DatabaseProperty,
  loaded: Map<string, DatabaseProperty[]>,
): Promise<string[]> {
  if (property.type === "formula" && property.formula) {
    const local = loaded.get(databaseId) ?? [];
    return formulaPropIds(property.formula.source).filter((id) => {
      const target = local.find((item) => item.id === id);
      return target?.type === "formula" || target?.type === "rollup";
    });
  }
  const rollup = property.rollup;
  if (property.type !== "rollup" || !rollup?.targetPropertyId) {
    return [];
  }
  const local = loaded.get(databaseId) ?? [];
  const relation = local.find((item) => item.id === rollup.relationPropertyId);
  const targetDatabaseId = relation?.relation?.targetDatabaseId;
  if (!targetDatabaseId) {
    return [];
  }
  if (!loaded.has(targetDatabaseId)) {
    loaded.set(targetDatabaseId, await propertyRows(db, userId, targetDatabaseId));
  }
  const target = loaded.get(targetDatabaseId)?.find((item) => item.id === rollup.targetPropertyId);
  if (target?.type === "formula" || target?.type === "rollup") {
    return [target.id];
  }
  return [];
}

async function assertNoCycle(db: D1Database, userId: UserId, databaseId: string, changed: DatabaseProperty, locals: readonly DatabaseProperty[]) {
  const loaded = new Map<string, DatabaseProperty[]>();
  const merged = locals.some((item) => item.id === changed.id)
    ? locals.map((item) => (item.id === changed.id ? changed : item))
    : [...locals, changed];
  loaded.set(databaseId, merged);
  const deps = new Map<string, string[]>();
  async function fill(dbId: string, property: DatabaseProperty, depth: number) {
    if (deps.has(property.id)) {
      return;
    }
    const edges = await dependencyEdges(db, userId, dbId, property, loaded);
    deps.set(property.id, edges);
    if (depth >= MAX_FORMULA_HOPS) {
      return;
    }
    for (const nextId of edges) {
      let owner = dbId;
      let next = loaded.get(dbId)?.find((item) => item.id === nextId);
      if (!next) {
        for (const [id, list] of loaded) {
          const found = list.find((item) => item.id === nextId);
          if (found) {
            next = found;
            owner = id;
            break;
          }
        }
      }
      if (next) {
        await fill(owner, next, depth + 1);
      }
    }
  }
  await fill(databaseId, changed, 0);
  if (formulaHasCycle(changed.id, deps)) {
    throw new ValidationError(REFUSALS.formulaCycle);
  }
}

async function assertRollup(db: D1Database, userId: UserId, databaseId: string, properties: readonly DatabaseProperty[], rollup: RollupConfig) {
  const relation = properties.find((item) => item.id === rollup.relationPropertyId);
  if (!relation || relation.type !== "relation" || !relation.relation) {
    throw new ValidationError(REFUSALS.property);
  }
  if (rollup.fn === "count") {
    return;
  }
  const targetProperties =
    relation.relation.targetDatabaseId === databaseId ? properties : await propertyRows(db, userId, relation.relation.targetDatabaseId);
  const target = targetProperties.find((item) => item.id === rollup.targetPropertyId);
  if (!target) {
    throw new ValidationError(REFUSALS.property);
  }
  const numeric = target.type === "number" || target.type === "formula" || target.type === "rollup";
  const ordered = numeric || target.type === "date";
  if ((rollup.fn === "sum" || rollup.fn === "average") && !numeric) {
    throw new ValidationError(REFUSALS.property);
  }
  if ((rollup.fn === "min" || rollup.fn === "max") && !ordered) {
    throw new ValidationError(REFUSALS.property);
  }
}

async function relationMirrorStatements(
  db: D1Database,
  userId: UserId,
  now: () => number,
  sourceDatabaseId: string,
  sourcePropertyId: string,
  targetDatabaseId: string,
  reversePropertyId: string,
) {
  const stored = await db
    .prepare(
      `SELECT page_properties.page_id AS page_id, page_properties.value_json AS value_json
       FROM page_properties
       JOIN pages
         ON pages.user_id = page_properties.user_id
        AND pages.id = page_properties.page_id
        AND pages.database_id = ?
        AND pages.deleted_at IS NULL
       WHERE page_properties.user_id = ? AND page_properties.property_id = ?`,
    )
    .bind(sourceDatabaseId, userId, sourcePropertyId)
    .all<Row>();
  const sameColumn = reversePropertyId === sourcePropertyId;
  const existing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const row of stored.results) {
    const pageId = asText(row.page_id);
    const list = parseIdList(row.value_json);
    if (sameColumn) {
      existing.set(pageId, list);
    }
    for (const targetId of list) {
      if (!ROW_ID_PATTERN.test(targetId)) {
        continue;
      }
      const bucket = incoming.get(targetId);
      if (bucket) {
        if (!bucket.includes(pageId)) {
          bucket.push(pageId);
        }
      } else {
        incoming.set(targetId, [pageId]);
      }
    }
  }
  const wanted = [...incoming.keys()];
  if (wanted.length === 0) {
    return [];
  }
  const valid = new Set<string>();
  for (const chunk of chunks(wanted, BIND_CHUNK)) {
    const marks = chunk.map(() => "?").join(", ");
    const found = await db
      .prepare(`SELECT id FROM pages WHERE user_id = ? AND database_id = ? AND id IN (${marks})`)
      .bind(userId, targetDatabaseId, ...chunk)
      .all<Row>();
    for (const row of found.results) {
      valid.add(asText(row.id));
    }
  }
  const timestamp = now();
  const writes: D1PreparedStatement[] = [];
  for (const [targetId, sources] of incoming) {
    if (!valid.has(targetId)) {
      continue;
    }
    const prior = sameColumn ? (existing.get(targetId) ?? []) : [];
    const list = prior.slice();
    for (const sourceId of sources) {
      if (!list.includes(sourceId)) {
        list.push(sourceId);
      }
    }
    if (sameColumn && list.length === prior.length) {
      continue;
    }
    if (list.length > MAX_RELATION_LINKS) {
      throw new ValidationError("Invalid property value");
    }
    writes.push(
      db
        .prepare(
          `INSERT INTO page_properties (user_id, page_id, property_id, value_json)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id, page_id, property_id) DO UPDATE SET value_json = excluded.value_json`,
        )
        .bind(userId, targetId, reversePropertyId, JSON.stringify(list)),
      db
        .prepare(
          `UPDATE pages
           SET updated_at = ?, version = version + 1
           WHERE user_id = ? AND id = ? AND database_id = ? AND deleted_at IS NULL`,
        )
        .bind(timestamp, userId, targetId, targetDatabaseId),
    );
  }
  return writes;
}

function touchHost(db: D1Database, userId: UserId, databaseId: string, timestamp: number) {
  return db
    .prepare(
      `UPDATE pages
       SET updated_at = ?, version = version + 1
       WHERE user_id = ? AND id = (
         SELECT page_id FROM databases WHERE user_id = ? AND id = ?
       )`,
    )
    .bind(timestamp, userId, userId, databaseId);
}

export function propertyMethods(db: D1Database, userId: UserId, now: () => number) {
  return {
    async createDatabaseProperty(databaseId: string, input: PropertyCreate): Promise<DatabaseProperty | null> {
      if (!(await visibleDatabase(db, userId, databaseId))) {
        return null;
      }
      if ((await propertyCount(db, userId, databaseId)) >= MAX_PROPERTIES) {
        throw new ValidationError("Property limit reached");
      }
      const existing = await propertyRows(db, userId, databaseId);
      const id = crypto.randomUUID();
      const options = publicOptions(input.options, null);
      let relation = null as DatabaseProperty["relation"];
      let rollup = null as DatabaseProperty["rollup"];
      let formula = null as DatabaseProperty["formula"];
      const statements = [];
      if (input.type === "relation" && input.relation) {
        if (!(await visibleDatabase(db, userId, input.relation.targetDatabaseId))) {
          return null;
        }
        const cross = input.relation.twoWay && input.relation.targetDatabaseId !== databaseId;
        if (cross && (await propertyCount(db, userId, input.relation.targetDatabaseId)) >= MAX_PROPERTIES) {
          throw new ValidationError("Property limit reached");
        }
        const reverseId = input.relation.twoWay ? (cross ? crypto.randomUUID() : id) : null;
        relation = {
          targetDatabaseId: input.relation.targetDatabaseId,
          twoWay: input.relation.twoWay,
          reversePropertyId: reverseId,
        };
        if (cross && reverseId) {
          const reverse = {
            targetDatabaseId: databaseId,
            twoWay: true,
            reversePropertyId: id,
          };
          statements.push(
            insertProperty(db, userId,
              reverseId,
              input.relation.targetDatabaseId,
              "relation",
              input.name,
              propertyConfigJson({ options: [], relation: reverse, rollup: null, formula: null }),
              sortKeyBetween(await tailSortKey(db, userId, input.relation.targetDatabaseId), null),
            ),
            rollbackGuard(db),
          );
        }
      } else if (input.type === "rollup" && input.rollup) {
        await assertRollup(db, userId, databaseId, existing, input.rollup);
        rollup = input.rollup;
      } else if (input.type === "formula" && input.formula) {
        formula = {
          source: compileFormula(input.formula.source, lookupName(existing, { id, name: input.name })),
        };
      }
      const created: DatabaseProperty = { id, name: input.name, type: input.type, options, relation, rollup, formula };
      if (created.type === "formula" || created.type === "rollup") {
        await assertNoCycle(db, userId, databaseId, created, existing);
      }
      const timestamp = now();
      if (input.type === "relation" && input.relation?.twoWay && input.relation.targetDatabaseId !== databaseId) {
        statements.push(touchHost(db, userId, input.relation.targetDatabaseId, timestamp));
      }
      statements.push(
        insertProperty(db, userId,
          id,
          databaseId,
          input.type,
          input.name,
          propertyConfigJson(created),
          sortKeyBetween(await tailSortKey(db, userId, databaseId), null),
        ),
        rollbackGuard(db),
        touchHost(db, userId, databaseId, timestamp),
      );
      await db.batch(statements);
      return showFormulas([...existing, created]).find((property) => property.id === id) ?? created;
    },

    async updateDatabaseProperty(
      databaseId: string,
      propertyId: string,
      patch: PropertyPatch,
    ): Promise<DatabaseProperty | null> {
      if (!(await visibleDatabase(db, userId, databaseId))) {
        return null;
      }
      const properties = await propertyRows(db, userId, databaseId);
      const current = properties.find((property) => property.id === propertyId);
      if (!current) {
        return null;
      }
      const name = patch.name ?? current.name;
      let options = current.options;
      let relation = current.relation;
      let rollup = current.rollup;
      let formula = current.formula;
      const linked: D1PreparedStatement[] = [];
      if (current.type === "relation" && patch.relation && current.relation && patch.relation.twoWay !== current.relation.twoWay) {
        if (!patch.relation.twoWay) {
          const reverseId = current.relation.reversePropertyId;
          const targetDatabaseId = current.relation.targetDatabaseId;
          relation = { ...current.relation, twoWay: false, reversePropertyId: null };
          if (reverseId && reverseId !== current.id) {
            const reverse = (await propertyRows(db, userId, targetDatabaseId)).find((item) => item.id === reverseId);
            if (reverse?.relation) {
              linked.push(
                updateProperty(db, userId,
                  targetDatabaseId,
                  reverse.id,
                  reverse.name,
                  propertyConfigJson({
                    options: reverse.options,
                    relation: { ...reverse.relation, twoWay: false, reversePropertyId: null },
                    rollup: null,
                    formula: null,
                  }),
                ),
              );
            }
          }
        } else if (current.relation.targetDatabaseId === databaseId) {
          linked.push(...(await relationMirrorStatements(db, userId, now, databaseId, current.id, databaseId, current.id)));
          relation = { ...current.relation, twoWay: true, reversePropertyId: current.id };
        } else {
          if (!(await visibleDatabase(db, userId, current.relation.targetDatabaseId))) {
            return null;
          }
          if ((await propertyCount(db, userId, current.relation.targetDatabaseId)) >= MAX_PROPERTIES) {
            throw new ValidationError("Property limit reached");
          }
          const reverseId = crypto.randomUUID();
          const mirror = await relationMirrorStatements(db, userId, now,
            databaseId,
            current.id,
            current.relation.targetDatabaseId,
            reverseId,
          );
          relation = { ...current.relation, twoWay: true, reversePropertyId: reverseId };
          linked.push(
            insertProperty(db, userId,
              reverseId,
              current.relation.targetDatabaseId,
              "relation",
              name,
              propertyConfigJson({
                options: [],
                relation: { targetDatabaseId: databaseId, twoWay: true, reversePropertyId: current.id },
                rollup: null,
                formula: null,
              }),
              sortKeyBetween(await tailSortKey(db, userId, current.relation.targetDatabaseId), null),
            ),
            rollbackGuard(db),
            ...mirror,
          );
        }
      }
      if (current.type === "rollup" && patch.rollup) {
        await assertRollup(db, userId, databaseId, properties, patch.rollup);
        rollup = patch.rollup;
      }
      if (current.type === "formula" && patch.formula) {
        formula = {
          source: compileFormula(patch.formula.source, lookupName(properties, { id: current.id, name })),
        };
      }
      const nextProperty: DatabaseProperty = { id: propertyId, name, type: current.type, options, relation, rollup, formula };
      if ((current.type === "formula" && patch.formula) || (current.type === "rollup" && patch.rollup)) {
        await assertNoCycle(db, userId, databaseId, nextProperty, properties);
      }
      const removed: string[] = [];
      if (patch.options) {
        const existing = new Set(current.options.map((option) => option.id));
        options = publicOptions(patch.options, existing);
        const kept = new Set(options.map((option) => option.id));
        for (const option of current.options) {
          if (!kept.has(option.id)) {
            removed.push(option.id);
          }
        }
      }
      const timestamp = now();
      const statements = removed.map((optionId) =>
        db
          .prepare(
            `UPDATE pages
             SET updated_at = ?, version = version + 1
             WHERE user_id = ?
               AND id IN (
                 SELECT page_id FROM page_properties
                 WHERE user_id = ? AND property_id = ?
                   AND (
                     value_json = ?
                     OR (
                       json_valid(value_json)
                       AND json_type(value_json) = 'array'
                       AND EXISTS (SELECT 1 FROM json_each(value_json) WHERE json_each.value = ?)
                     )
                   )
               )`,
          )
          .bind(timestamp, userId, userId, propertyId, JSON.stringify(optionId), optionId),
      );
      if (removed.length > 0) {
        const stored = await db
          .prepare(
            `SELECT page_id, value_json
             FROM page_properties
             WHERE user_id = ? AND property_id = ?`,
          )
          .bind(userId, propertyId)
          .all<Row>();
        const removedSet = new Set(removed);
        for (const cell of stored.results) {
          let parsed: unknown;
          try {
            parsed = parseJson(cell.value_json);
          } catch {
            continue;
          }
          const pageId = asText(cell.page_id);
          const clear = db
            .prepare(
              `DELETE FROM page_properties
               WHERE user_id = ? AND property_id = ? AND page_id = ?`,
            )
            .bind(userId, propertyId, pageId);
          if (typeof parsed === "string") {
            if (removedSet.has(parsed)) {
              statements.push(clear);
            }
            continue;
          }
          if (!Array.isArray(parsed)) {
            continue;
          }
          const next = parsed.filter((item) => typeof item !== "string" || !removedSet.has(item));
          if (next.length === parsed.length) {
            continue;
          }
          if (next.length === 0) {
            statements.push(clear);
            continue;
          }
          statements.push(
            db
              .prepare(
                `UPDATE page_properties
                 SET value_json = ?
                 WHERE user_id = ? AND property_id = ? AND page_id = ?`,
              )
              .bind(JSON.stringify(next), userId, propertyId, pageId),
          );
        }
      }
      const saved = { ...nextProperty, options };
      statements.push(...linked);
      statements.push(updateProperty(db, userId, databaseId, propertyId, name, propertyConfigJson(saved)), rollbackGuard(db));
      await db.batch(statements);
      const listed = properties.map((property) => (property.id === propertyId ? saved : property));
      return showFormulas(listed).find((property) => property.id === propertyId) ?? saved;
    },

    async deleteDatabaseProperty(databaseId: string, propertyId: string): Promise<boolean> {
      const database = await visibleDatabase(db, userId, databaseId);
      if (!database) {
        return false;
      }
      const properties = await propertyRows(db, userId, databaseId);
      const current = properties.find((property) => property.id === propertyId);
      if (!current) {
        return false;
      }
      const view = await storedView(db, userId, databaseId, properties);
      const nextView = viewWithoutProperty(view.config, propertyId);
      const timestamp = now();
      const reverse =
        current.type === "relation" && current.relation?.reversePropertyId && current.relation.reversePropertyId !== current.id
          ? (await propertyRows(db, userId, current.relation.targetDatabaseId)).find((item) => item.id === current.relation?.reversePropertyId)
          : undefined;
      await db.batch([
        db
          .prepare(
            `UPDATE pages
             SET updated_at = ?, version = version + 1
             WHERE user_id = ?
               AND id IN (
                 SELECT page_id FROM page_properties
                 WHERE user_id = ? AND property_id = ?
               )`,
          )
          .bind(timestamp, userId, userId, propertyId),
        db.prepare("DELETE FROM page_properties WHERE user_id = ? AND property_id = ?").bind(userId, propertyId),
        db
          .prepare(
            `DELETE FROM database_properties
             WHERE user_id = ? AND id = ? AND database_id = ?`,
          )
          .bind(userId, propertyId, databaseId),
        rollbackGuard(db),
        db
          .prepare(
            `UPDATE database_views
             SET config_json = ?
             WHERE user_id = ? AND database_id = ?`,
          )
          .bind(viewJson(nextView), userId, databaseId),
        ...(reverse?.relation && current.relation
          ? [
              updateProperty(db, userId,
                current.relation.targetDatabaseId,
                reverse.id,
                reverse.name,
                propertyConfigJson({
                  options: reverse.options,
                  relation: { ...reverse.relation, twoWay: false, reversePropertyId: null },
                  rollup: null,
                  formula: null,
                }),
              ),
            ]
          : []),
      ]);
      return true;
    },
  } satisfies Partial<UserData>;
}
