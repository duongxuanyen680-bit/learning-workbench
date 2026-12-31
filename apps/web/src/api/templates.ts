import type { TemplateCreated, TemplateSummary } from "@workbench/domain";
import { load, path } from "./http";
import { listOf, nullable, oneOf, shape, text } from "./read";

const summary = { id: text, title: text, kind: oneOf(["page", "database"]), databaseId: nullable(text) };
const readTemplateCreated = shape<TemplateCreated>({ ...summary, pageId: text });
const readTemplates = shape<{ templates: TemplateSummary[] }>({ templates: listOf(shape<TemplateSummary>(summary)) });
const readInserted = shape<{ blockIds: string[] }>({ blockIds: listOf(text) });

export async function listTemplates(filter: { kind: "page" } | { databaseId: string }): Promise<TemplateSummary[]> {
  return (await load("/api/templates", readTemplates, { query: filter })).templates;
}

export function createTemplate(
  input: Pick<TemplateSummary, "kind" | "title" | "databaseId">, idempotencyKey: string,
): Promise<TemplateCreated> {
  return load("/api/templates", readTemplateCreated, { method: "POST", json: input, idempotencyKey });
}

export function savePageAsTemplate(pageId: string, idempotencyKey: string): Promise<TemplateCreated> {
  return load(path`/api/pages/${pageId}/template`, readTemplateCreated, { method: "POST", json: {}, idempotencyKey });
}

/** 把模板内容插到指定内容块之后，返回新内容块的编号。 */
export async function insertPageTemplate(
  pageId: string, templateId: string, afterBlockId: string | null, idempotencyKey: string,
): Promise<string[]> {
  const inserted = await load(path`/api/pages/${pageId}/insert-template`, readInserted, {
    method: "POST", json: { templateId, afterBlockId }, idempotencyKey,
  });
  return inserted.blockIds;
}
