// Bundled without dependencies for the standard-user process on the hosted Windows runner.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { createFsObjectStore } from "../packages/local-runtime/src/fs-object-store.ts";
import { replaceFile } from "../packages/local-runtime/src/workspace-files.ts";

const log = [];
try {
  const groups = execFileSync("whoami.exe", ["/groups", "/fo", "csv"], { encoding: "utf8" });
  assert.doesNotMatch(groups, /S-1-5-32-544\b/);
  log.push("Standard user, no Administrators group");

  const store = createFsObjectStore("work");
  const block = i => new Uint8Array(200000).fill(i);
  await store.put("race", block(0));
  let reads = 0;
  let done = false;
  const reader = (async () => {
    do {
      const bytes = await readFile("work/race");
      assert.equal(bytes.length, 200000);
      assert.ok(bytes.equals(Buffer.alloc(200000, bytes[0])));
      reads++;
    } while (!done);
  })();
  try {
    for (let i = 1; i <= 50; i++) await store.put("race", block(i));
  } finally {
    done = true;
    await reader;
  }
  assert.ok(reads > 1);
  assert.deepEqual(await readFile("work/race"), Buffer.from(block(50)));
  log.push("50/50 concurrent replacements, " + reads + " complete reads");

  for (const path of ["work/held", "readonly/file"]) {
    let code;
    await assert.rejects(replaceFile(path, "new"), (error) => {
      code = error.code;
      return ["EPERM", "EBUSY", "EACCES"].includes(code);
    });
    assert.equal(await readFile(path, "utf8"), "original");
    log.push(path + " rejected with " + code + ", original intact");
  }
  assert.deepEqual((await readdir("work")).sort(), ["held", "race"]);
  assert.deepEqual(await readdir("readonly"), ["file"]);
} catch (error) {
  log.push(String(error.stack ?? error));
  process.exitCode = 1;
} finally {
  await writeFile("work/result.txt", log.join("\n"));
}
