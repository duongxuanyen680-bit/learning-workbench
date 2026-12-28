import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

register("../scripts/load-ts.mjs", import.meta.url);
const { writeAtomic } = await import("../packages/local-runtime/src/workspace-files.ts");
const { createFsObjectStore } = await import("../packages/local-runtime/src/fs-object-store.ts");
const { writeDataDir } = await import("../apps/desktop/src/data-dir.ts");
const { writeWindowState } = await import("../apps/desktop/src/window-state.ts");
const { writeHtmlRegistry } = await import("../apps/desktop/src/html-registry.ts");
const { writeKaoyanConfig } = await import("../apps/desktop/src/kaoyan-config.ts");
const { appendRecoveryLog, readRecentRecoveryLog } = await import("../apps/desktop/src/recovery-log.ts");

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), "workbench-写入-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const issue = (code) => Object.assign(new Error("private path and answer"), { code });

if (process.argv[2] === "interrupt") {
  const store = createFsObjectStore(process.argv[3]);
  await store.put("file", new ReadableStream({
    pull(controller) {
      if (!this.sent) {
        this.sent = true;
        controller.enqueue(new Uint8Array(4096));
      } else {
        process.send("staged");
        return new Promise(() => setInterval(() => {}, 1000));
      }
    },
  }, { highWaterMark: 0 }));
} else {
  test("04 同一路径按提交顺序发布，慢流不会覆盖后来的写入，其他路径可以并行", async (t) => {
    const dir = await sandbox(t);
    const a = createFsObjectStore(dir);
    const b = createFsObjectStore(dir);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const first = a.put("file", new ReadableStream({
      async pull(controller) {
        started.resolve();
        await release.promise;
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    }, { highWaterMark: 0 }));
    await started.promise;
    const second = b.put("file", new Uint8Array([2]));
    try {
      await b.put("other", new Uint8Array([3]));
      assert.equal(await Promise.race([second.then(() => "overtook"), delay(100, "queued")]), "queued");
    } finally {
      release.resolve();
      await Promise.all([first, second]);
    }
    assert.deepEqual([...await readFile(join(dir, "file"))], [2]);
  });

  test("04 四类配置并发写入同一路径，只保留最后一份完整 JSON", async (t) => {
    const dir = await sandbox(t);
    const writes = Array.from({ length: 16 }, (_, i) => [
      writeDataDir(dir, String(i)), writeWindowState(dir, { width: 780 + i, height: 600, maximized: false }),
      writeHtmlRegistry(dir, [{ title: String(i) }]), writeKaoyanConfig(dir, { profilePath: String(i) }),
    ]).flat();
    const states = await Promise.allSettled(writes);
    assert.deepEqual(states.filter(s => s.status === "rejected").map(s => s.reason.code), []);
    const json = async name => JSON.parse(await readFile(join(dir, name + ".json"), "utf8"));
    assert.equal((await json("desktop-settings")).dataDir, "15");
    assert.equal((await json("window-state")).width, 795);
    assert.equal((await json("html-registry")).entries[0].title, "15");
    assert.equal((await json("kaoyan-config")).profilePath, "15");
    assert.equal((await readdir(dir)).length, 4);
  });

  test("04 仅重试短暂占用的替换，每次都复核镜像所有权", async (t) => {
    const dir = await sandbox(t);
    const file = join(dir, "file");
    await writeFile(file, "old");
    let checks = 0;
    const sources = [];
    assert.equal(await writeAtomic(file, "new", async () => ++checks > 0, {
      platform: "win32",
      async renameFile(temp, dest) {
        assert.equal(await readFile(dest, "utf8"), "old");
        assert.equal(await readFile(temp, "utf8"), "new");
        sources.push(temp);
        if (sources.length <= 3) throw issue(["EPERM", "EACCES", "EBUSY"][sources.length - 1]);
        await rename(temp, dest);
      },
    }), true);
    assert.equal(checks, 4);
    assert.equal(new Set(sources).size, 1);
    assert.equal(await writeAtomic(file, "mine", async () => (await readFile(file, "utf8")) === "new", {
      async renameFile() { await writeFile(file, "manual"); throw issue("EBUSY"); },
    }), false);
    assert.equal(await readFile(file, "utf8"), "manual");
    assert.deepEqual(await readdir(dir), ["file"]);
  });

  test("04 持续读取造成多次短暂占用时仍能完成替换", async (t) => {
    const file = join(await sandbox(t), "file");
    await writeFile(file, "old");
    let attempts = 0;
    assert.equal(await writeAtomic(file, "new", async () => true, {
      async renameFile(temp, dest) {
        if (++attempts <= 15) throw issue("EBUSY");
        await rename(temp, dest);
      },
    }), true);
    assert.equal(await readFile(file, "utf8"), "new");
  });

  test("04 长期占用有上限，权限不足、空间不足和断盘不重试，原件始终可读", async (t) => {
    const dir = await sandbox(t);
    const file = join(dir, "file");
    await writeFile(file, "old");
    for (const code of ["EACCES", "EPERM", "ENOSPC", "ENODEV", "EIO", "EROFS", "EBUSY"]) {
      let attempts = 0;
      await assert.rejects(writeAtomic(file, "new", async () => true, {
        platform: "linux", async renameFile() { attempts++; throw issue(code); },
      }), { code });
      if (code === "EBUSY") assert.ok(attempts > 1 && attempts <= 20);
      else assert.equal(attempts, 1, code);
      assert.equal(await readFile(file, "utf8"), "old");
      assert.deepEqual(await readdir(dir), ["file"]);
    }
    await chmod(file, 0o444);
    try {
      let attempts = 0;
      await assert.rejects(writeAtomic(file, "new", async () => true, {
        platform: "win32", async renameFile() { attempts++; throw issue("EPERM"); },
      }), { code: "EPERM" });
      assert.equal(attempts, 1);
    } finally {
      await chmod(file, 0o600);
    }
    await assert.rejects(createFsObjectStore(dir).put("file", new ReadableStream({
      pull(controller) { controller.error(issue("ENOSPC")); },
    })), { code: "ENOSPC" });
    assert.equal(await readFile(file, "utf8"), "old");
    assert.deepEqual(await readdir(dir), ["file"]);
  });

  test("04 暂存中强制结束进程后原件完整，重开后仍能替换", async (t) => {
    const dir = await sandbox(t);
    const file = join(dir, "file");
    await writeFile(file, "old");
    const child = fork(fileURLToPath(import.meta.url), ["interrupt", dir], { execArgv: [] });
    const exited = once(child, "exit");
    try {
      const [message] = await Promise.race([once(child, "message"), exited]);
      assert.equal(message, "staged");
      assert.equal((await readdir(dir)).filter(s => s.startsWith(".tmp-")).length, 1);
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    assert.equal(await readFile(file, "utf8"), "old");
    await createFsObjectStore(dir).put("file", new TextEncoder().encode("new"));
    assert.equal(await readFile(file, "utf8"), "new");
  });

  test("04 诊断日志限长且仅保留版本、操作编号、状态与错误码", async (t) => {
    const dir = await sandbox(t);
    const secret = "user@example.com/试卷/我的作答";
    await writeFile(join(dir, "workbench-recovery.log"), (secret + "\n").repeat(4000));
    await appendRecoveryLog(dir, {
      version: "0.1.0", phase: "open", status: "failed", code: "ENOSPC", message: secret,
    });
    const { lines, logPath } = await readRecentRecoveryLog(dir);
    const log = await readFile(logPath, "utf8");
    assert.ok(Buffer.byteLength(log) <= 65536);
    assert.ok(!log.includes(secret));
    const row = JSON.parse(lines.at(-1));
    assert.match(row.operationId, /^[a-f0-9-]{36}$/);
    assert.equal(row.version, "0.1.0");
    assert.equal(row.code, "ENOSPC");
  });
}
