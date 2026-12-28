import assert from "node:assert/strict";
import { cp, mkdtemp } from "node:fs/promises";
import path from "node:path";

export async function verifyFixture(page, workspace) {
  const backup = await mkdtemp(path.join(path.dirname(workspace), "recovered-"));
  await cp(workspace, backup, { recursive: true });
  const result = await page.evaluate(async (profile) => {
    const model = await (await fetch("/api/kaoyan/model")).json();
    const response = await fetch("/api/kaoyan/verify-backup", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: model.binding.id, backup: profile }),
    });
    return response.json();
  }, path.join(backup, "profile.json"));
  assert.equal(result.ok, true, JSON.stringify(result));
}

export async function boundBody(page, body) {
  const model = await page.evaluate(async () => (await fetch("/api/kaoyan/model")).json());
  return { ...body, operation: {
    requestId: crypto.randomUUID(), workspaceId: model.binding.id,
    inputHash: model.input_hash, asOf: model.as_of,
  } };
}
