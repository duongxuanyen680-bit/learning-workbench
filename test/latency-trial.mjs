/** 临时：量保存和新增行的用时，同时量磁盘落盘用时。开 PR 前删除。 */
import { open } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import path from "node:path";
import { realTmpdir } from "../scripts/test-helpers.mjs";
import { launchDesktop, NATIVE } from "./helpers/desktop.mjs";
import { call, waitForShell } from "./helpers/desktop-suite.mjs";

const rounds = Number(process.env.ROUNDS ?? 60);
const probe = await open(path.join(await mkdtemp(path.join(realTmpdir(), "probe-")), "f"), "a");
const disk = async () => {
  const start = performance.now();
  await probe.write(Buffer.alloc(4096, 1));
  await probe.sync();
  return performance.now() - start;
};
const session = await launchDesktop({});
const { page } = session;
await waitForShell(page);
const host = await call(page, "/api/pages", "POST", { title: "量", icon: null, parentId: null });
const note = await call(page, "/api/pages", "POST", { title: "记", icon: null, parentId: null });
const db = await call(page, "/api/databases", "POST", { pageId: host.body.id, placement: "page" });
const kinds = {
  get: () => call(page, "/api/pages/" + note.body.id),
  put: (i) => call(page, `/api/pages/${note.body.id}/blocks`, "PUT", { upserts: [{ id: "b" + i, parentBlockId: null, sortKey: `a0${String(i).padStart(4, "0")}1`, type: "mathBlock", props: {}, content: "x", baseVersion: null }], deletes: [] }),
  row: (i) => call(page, `/api/databases/${db.body.id}/rows`, "POST", { title: "行" + i }),
};
const seen = { get: [], put: [], row: [] };
for (let i = 0; i < rounds; i += 1) {
  for (const [kind, run] of Object.entries(kinds)) {
    await page.waitForTimeout(1000);
    const [answer, flush] = await Promise.all([run(i), disk()]);
    if (answer.status >= 300) throw new Error(kind + answer.text);
    seen[kind].push([answer.ms, flush]);
  }
}
const name = NATIVE ? "native" : "electron";
for (const [kind, list] of Object.entries(seen)) {
  const ms = list.map(([a]) => a).sort((a, b) => a - b);
  const fl = list.map(([, a]) => a).sort((a, b) => a - b);
  const at = (arr, q) => arr[Math.min(arr.length - 1, Math.floor(arr.length * q))].toFixed(1);
  console.log(`LAT ${name} ${kind} p50=${at(ms, 0.5)} p90=${at(ms, 0.9)} max=${at(ms, 1)} over400=${ms.filter((x) => x > 400).length} | disk p50=${at(fl, 0.5)} p90=${at(fl, 0.9)} max=${at(fl, 1)}`);
  console.log(`LATSLOW ${name} ${kind} ` + list.map(([a, b], i) => [i, Math.round(a), Math.round(b)]).filter(([, a, b]) => a > 100 || b > 100).map((x) => x.join("/")).join(" "));
}
await session.close();
await probe.close();
