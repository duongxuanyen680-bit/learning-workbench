// 建立小容量虚拟磁盘，验证真实写满和掉盘。只在 GitHub 托管的一次性 Windows 机器上运行。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
  call, candidateSandbox, createPage, pageTitles, pointerOf, pointTo, recovery, retryOpen, shell,
} from "../../../scripts/candidate-helpers.mjs";
import { packagedApp } from "../../../scripts/desktop-session.mjs";
import { realTmpdir } from "../../../scripts/test-helpers.mjs";

assert.ok(process.env.GITHUB_ACTIONS === "true" && process.env.WB_RUNNER_KIND === "github-hosted" && process.platform === "win32",
  "本用例会挂载虚拟磁盘，只能在 GitHub 托管的 Windows 机器上运行");
assert.ok(packagedApp, "请通过 npm run test:candidate 运行");

// diskpart 脚本只用 ASCII，因此虚拟磁盘文件不放在含中文的临时目录里。删除前必须先卸载。
const vhdDir = await mkdtemp(path.join(realTmpdir(), "workbench-vhd-"));
const vhd = path.join(vhdDir, "disk.vhdx");
const box = await candidateSandbox("disk", async () => {
  if (existsSync(drive)) await detach();
  await rm(vhdDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const letter = [..."ZYXWVUTSRQP"].find((item) => !existsSync(item + ":\\"));
const drive = letter + ":\\";

async function diskpart(...lines) {
  const script = path.join(vhdDir, "diskpart.txt");
  const text = lines.join("\r\n") + "\r\n";
  assert.match(text, /^[\x00-\x7f]+$/, "diskpart 脚本只能含 ASCII");
  await writeFile(script, text, "ascii");
  execFileSync("diskpart.exe", ["/s", script], { stdio: "inherit" });
}

async function until(check, message) {
  const deadline = Date.now() + 20000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const attach = async () => {
  await diskpart(`select vdisk file="${vhd}"`, "attach vdisk");
  await until(() => existsSync(drive), "虚拟磁盘未重新出现");
};
const detach = async () => {
  await diskpart(`select vdisk file="${vhd}"`, "detach vdisk");
  await until(() => !existsSync(drive), "虚拟磁盘未移除");
};

await diskpart(`create vdisk file="${vhd}" maximum=128 type=expandable`, `select vdisk file="${vhd}"`, "attach vdisk",
  "create partition primary", "format fs=ntfs quick label=WBTEST", `assign letter=${letter}`);
await until(() => existsSync(drive), "虚拟磁盘未就绪");

async function fillDisk(file) {
  const handle = await open(file, "w");
  try {
    for (let size = 1024 * 1024; size >= 512; size = Math.floor(size / 2)) {
      const chunk = Buffer.alloc(size, 1);
      try {
        while (true) await handle.write(chunk);
      } catch (error) {
        assert.equal(error.code, "ENOSPC");
      }
    }
  } finally {
    await handle.close();
  }
}

test("真实磁盘写满：保存和备份报告失败，已确认内容不丢，释放空间后可继续", async (t) => {
  const userData = await box.dir("full-user");
  const data = drive + "资料库";
  const backups = drive + "备份";
  await mkdir(data);
  await mkdir(backups);
  await pointTo(userData, data);
  await writeFile(path.join(userData, "backup-settings.json"), JSON.stringify({ root: backups }));
  let session = await box.launch(userData);
  let { page } = session;
  await shell(page);
  const confirmed = ["写满前"];
  await createPage(page, "写满前");
  const filler = drive + "filler.bin";
  await fillDisk(filler);
  t.diagnostic(`写满后可用 ${(await statfs(drive)).bavail} 簇`);

  let failure = null;
  for (let index = 0; index < 500 && !failure; index++) {
    const title = `写满 ${index} ` + "长".repeat(120);
    const result = await call(page, "/api/pages", "POST", { title });
    if (result.status === 201) confirmed.push(title);
    else failure = result;
  }
  assert.ok(failure, "磁盘写满后保存应失败");
  assert.ok(failure.status >= 500, failure.text);
  t.diagnostic(`写满后首次失败：${failure.status} ${failure.text}`);
  const upload = await page.evaluate(async () => {
    const bytes = new Uint8Array(2 * 1024 * 1024);
    bytes.set(new TextEncoder().encode("%PDF-1.4\n"));
    const reserved = await fetch("/api/files", {
      method: "POST", body: JSON.stringify({ name: "写满.pdf", contentType: "application/pdf", byteCount: bytes.length }),
    });
    if (!reserved.ok) return false;
    return (await fetch((await reserved.json()).uploadPath, { method: "PUT", body: bytes })).ok;
  });
  assert.equal(upload, false, "磁盘写满后上传不得报告成功");
  const backup = await page.evaluate(() => window.workbenchDesktop.createBackup());
  assert.equal(backup.status, "rejected", JSON.stringify(backup));
  t.diagnostic(`写满后备份：${backup.message}`);
  const status = await page.evaluate(() => window.workbenchDesktop.getBackupStatus());
  assert.deepEqual(status.backups, [], "不得留下看似可用的备份");

  await rm(filler);
  confirmed.push("释放后");
  await createPage(page, "释放后");
  await session.close();
  session = await box.launch(userData);
  ({ page } = session);
  await shell(page);
  assert.deepEqual((await pageTitles(page)).sort(), confirmed.sort());
  const retried = await page.evaluate(() => window.workbenchDesktop.createBackup());
  assert.equal(retried.status, "created", JSON.stringify(retried));
  await session.close();
  assert.equal((await readdir(backups)).length, 1);
});

test("真实掉盘：运行中保存失败，重启进入恢复窗口，接回后已确认内容仍在", async (t) => {
  const userData = await box.dir("detach-user");
  const data = drive + "掉盘库";
  await mkdir(data);
  await pointTo(userData, data);
  let session = await box.launch(userData);
  await shell(session.page);
  await createPage(session.page, "掉盘前");
  await detach();
  const lost = await call(session.page, "/api/pages", "POST", { title: "掉盘后" });
  t.diagnostic(`掉盘后保存：${lost.status} ${lost.text}`);
  assert.ok(lost.status >= 500, "掉盘后不得报告保存成功");
  await session.close();

  session = await box.launch(userData);
  await recovery(session.page, ["missing-offline"]);
  assert.equal(await pointerOf(userData), data);
  await attach();
  const page = await retryOpen(session);
  assert.deepEqual(await pageTitles(page), ["掉盘前"]);
  await session.close();
});
