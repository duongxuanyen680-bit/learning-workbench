import type { SearchHit } from "@workbench/domain";
import { load } from "./http";
import { listOf, nullable, oneOf, shape, text } from "./read";

const readResults = shape<{ results: SearchHit[] }>({
  results: listOf(shape<SearchHit>({
    kind: oneOf(["page", "block", "file"]), id: text, pageId: nullable(text), title: text, snippet: text,
  })),
});

export async function searchWorkbench(query: string): Promise<SearchHit[]> {
  return (await load("/api/search", readResults, { query: { q: query } })).results;
}
