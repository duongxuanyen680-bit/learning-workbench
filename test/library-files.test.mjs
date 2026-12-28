import { queryLocalSql } from "../scripts/local-sql.mjs";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const ID3 = Buffer.from("ID3\x03\x00\x00\x00");
const MAGIC = "文件内容和类型对不上，没有上传。";

let server;
let browser;

function onePagePdf() {
  const stream = "0.1 0.2 0.8 rg\n30 30 140 140 re\nf\n";
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream\nendobj\n`,
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body));
    body += object;
  }
  const start = Buffer.byteLength(body);
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index < offsets.length; index += 1) {
    xref += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer);
}

const PDF = onePagePdf();

async function until(check, message, ms = 20000) {
  const deadline = performance.now() + ms;
  let last = null;
  while (performance.now() < deadline) {
    try {
      if (await check()) {
        return;
      }
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(last ? `${message}: ${last}` : message);
}

async function createPage(title) {
  const response = await fetch(`${server.origin}/api/pages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, icon: null, parentId: null }),
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  return JSON.parse(text);
}

async function getBlocks(pageId) {
  const items = [];
  let cursor = null;
  for (let hop = 0; hop < 10; hop += 1) {
    const url = new URL(`${server.origin}/api/pages/${pageId}/blocks`);
    url.searchParams.set("pageSize", "50");
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    const response = await fetch(url);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const body = JSON.parse(text);
    items.push(...body.blocks);
    if (!body.nextCursor) {
      return items;
    }
    cursor = body.nextCursor;
  }
  return items;
}

async function uploadReady(name, type, bytes) {
  const reserved = await fetch(`${server.origin}/api/files`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, contentType: type, byteCount: bytes.length }),
  });
  const slotText = await reserved.text();
  assert.equal(reserved.status, 201, slotText);
  const slot = JSON.parse(slotText);
  const put = await fetch(`${server.origin}${slot.uploadPath}`, { method: "PUT", body: bytes });
  assert.equal(put.status, 200, await put.text());
}

async function openEditor(page, id) {
  await page.goto(`${server.origin}/#/library/${encodeURIComponent(id)}`);
  await page.locator(".bn-editor").waitFor();
}

async function waitSaved(page, pageId, parts) {
  await until(async () => {
    if ((await page.getByText("已保存", { exact: true }).count()) === 0) {
      return false;
    }
    const text = JSON.stringify(await getBlocks(pageId));
    return parts.every((part) => text.includes(part));
  }, `saved ${parts.join(",")}`);
}

async function sendFiles(page, selector, kind, files) {
  const prevented = await page.locator(selector).evaluate((element, payload) => {
    const transfer = new DataTransfer();
    for (const item of payload.files) {
      transfer.items.add(new File([Uint8Array.from(item.bytes)], item.name, { type: item.type }));
    }
    if (payload.kind === "paste") {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: transfer });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    }
    const over = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer });
    if (!over.dataTransfer) {
      Object.defineProperty(over, "dataTransfer", { value: transfer });
    }
    element.dispatchEvent(over);
    const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer });
    if (!drop.dataTransfer) {
      Object.defineProperty(drop, "dataTransfer", { value: transfer });
    }
    element.dispatchEvent(drop);
    return drop.defaultPrevented;
  }, {
    kind,
    files: files.map((file) => ({ name: file.name, type: file.type, bytes: [...file.bytes] })),
  });
  assert.equal(prevented, true, kind);
}

function filePayload(name, type, bytes) {
  return { name, type, bytes };
}

async function canvasHasInk(page) {
  return page.locator(".pdf-view canvas").evaluate((canvas) => {
    if (!(canvas instanceof HTMLCanvasElement) || canvas.width === 0 || canvas.height === 0) {
      return false;
    }
    const data = canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data;
    if (!data) {
      return false;
    }
    for (let index = 0; index < data.length; index += 4) {
      const alpha = data[index + 3] ?? 0;
      const red = data[index] ?? 255;
      const green = data[index + 1] ?? 255;
      const blue = data[index + 2] ?? 255;
      if (alpha > 8 && (red < 250 || green < 250 || blue < 250)) {
        return true;
      }
    }
    return false;
  });
}

before(async () => {
  server = await startLocalWorker();
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

test("资料库能上传、看到进度，刷新后还在，删除后内容 404", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.goto(`${server.origin}/#/`);
    const libraryButton = page.getByRole("button", { name: "资料库", exact: true });
    await libraryButton.waitFor();
    assert.equal(await page.locator("nav a", { hasText: "资料库" }).count(), 0);
    const target = await libraryButton.boundingBox();
    assert.ok(target && target.height >= 40 && target.width >= 40);
    await libraryButton.click();
    await page.getByRole("heading", { level: 1, name: "资料库", exact: true }).waitFor();
    await until(async () => (await page.getByText("正在读取", { exact: true }).count()) === 0, "files ready");
    await page.getByText("还没有文件", { exact: true }).waitFor();
    assert.equal(await page.locator("main .primary").count(), 1);

    await page.route((url) => /\/api\/files\/[^/]+\/content$/.test(url.pathname), async (route) => {
      if (route.request().method() === "PUT") {
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
      await route.continue();
    });
    const bar = page.getByRole("progressbar");
    await page.locator("main input[type=file]").setInputFiles({ name: "dot.png", mimeType: "image/png", buffer: PNG });
    await bar.waitFor();
    assert.equal(await bar.getAttribute("aria-valuemin"), "0");
    assert.equal(await bar.getAttribute("aria-valuemax"), "100");
    assert.equal(await bar.getAttribute("aria-valuenow"), "0");
    await page.getByRole("cell", { name: /dot\.png/ }).waitFor();
    assert.equal(await page.locator("main .primary").count(), 1);
    const headers = (await page.locator("main table th").allInnerTexts()).map((text) => text.trim());
    assert.deepEqual(headers, ["名称", "类型", "大小", "上次编辑时间"]);
    assert.equal(await page.locator("main table th.num").first().evaluate((element) => getComputedStyle(element).textAlign), "right");
    assert.equal(
      (await page.locator("main table td.num").first().evaluate((element) => getComputedStyle(element).fontVariantNumeric)).includes("tabular-nums"),
      true,
    );
    const href = await page.getByRole("link", { name: "下载", exact: true }).getAttribute("href");
    assert.ok(href && href.startsWith("/api/files/") && !href.includes("://"));
    await page.reload();
    await page.getByRole("cell", { name: /dot\.png/ }).waitFor();

    await page.getByRole("button", { name: "删除", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "删除文件" });
    await dialog.waitFor();
    assert.equal(await dialog.locator(".primary").count(), 0);
    await dialog.getByRole("button", { name: "删除", exact: true }).click();
    await until(async () => (await page.getByRole("cell", { name: /dot\.png/ }).count()) === 0, "row gone");
    const content = await fetch(`${server.origin}${href}`);
    assert.equal(content.status, 404);
  } finally {
    await page.close();
  }
});

test("编辑器拖入图片和 PDF，刷新后还在；docx 只有下载链接", async () => {
  const created = await createPage("块页");
  const office = await createPage("办公页");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openEditor(page, created.id);
    await sendFiles(page, ".page-editor", "drop", [
      filePayload("dot.png", "image/png", PNG),
      filePayload("page.pdf", "application/pdf", PDF),
    ]);
    await waitSaved(page, created.id, ["dot.png", "page.pdf"]);
    await page.reload();
    await page.locator(".bn-editor").waitFor();
    const image = page.locator(".file-block img");
    await image.waitFor();
    assert.equal(await image.getAttribute("alt"), "dot.png");
    assert.equal(await image.evaluate((node) => node.complete && node.naturalWidth > 0), true);
    assert.equal((await image.getAttribute("src"))?.startsWith("/api/files/"), true);
    await page.getByRole("button", { name: "上一页", exact: true }).waitFor();
    await page.getByRole("button", { name: "下一页", exact: true }).waitFor();
    await page.getByText("第 1 页", { exact: true }).waitFor();
    await until(() => canvasHasInk(page), "pdf ink");

    await openEditor(page, office.id);
    await sendFiles(page, ".page-editor", "drop", [filePayload("note.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ZIP)]);
    await waitSaved(page, office.id, ["note.docx"]);
    await page.reload();
    await page.getByText("note.docx", { exact: true }).waitFor();
    await page.getByRole("link", { name: "下载", exact: true }).waitFor();
    assert.equal(await page.locator("canvas").count(), 0);
    assert.equal(await page.locator("iframe").count(), 0);

    const blocks = await getBlocks(created.id);
    const imageBlock = blocks.find((block) => block.type === "imageBlock");
    assert.ok(imageBlock);
    const removed = await fetch(`${server.origin}/api/files/${imageBlock.props.fileId}`, { method: "DELETE" });
    assert.equal(removed.status, 409);
    queryLocalSql(server.persistDir, `DELETE FROM files WHERE id = '${imageBlock.props.fileId}'`);
    await openEditor(page, created.id);
    await page.getByRole("alert").filter({ hasText: "文件已删除" }).waitFor();
    await page.locator(".bn-editor").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("还能改");
    await waitSaved(page, created.id, ["还能改"]);
    await page.reload();
    await page.getByText("还能改", { exact: true }).waitFor();
    await page.getByRole("alert").filter({ hasText: "文件已删除" }).waitFor();
  } finally {
    await page.close();
  }
});

test("粘贴 txt 进资料库，mp3 字节被拒绝且不进表", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.goto(`${server.origin}/#/files`);
    await page.getByRole("heading", { level: 1, name: "资料库", exact: true }).waitFor();
    await until(async () => (await page.getByText("正在读取", { exact: true }).count()) === 0, "files ready");
    await sendFiles(page, ".library-sheet", "paste", [filePayload("特征值.txt", "text/plain", Buffer.from("笔记特征值\n"))]);
    await page.getByRole("cell", { name: /特征值\.txt/ }).waitFor();
    await sendFiles(page, ".library-sheet", "paste", [filePayload("noise.txt", "text/plain", ID3)]);
    await page.getByRole("alert").filter({ hasText: MAGIC }).waitFor();
    assert.equal(await page.getByRole("cell", { name: /noise\.txt/ }).count(), 0);
  } finally {
    await page.close();
  }
});

test("Ctrl+K 能搜到正文和文件名，Esc 之后键盘还能打字", async () => {
  await uploadReady("特征值.txt", "text/plain", Buffer.from("笔记特征值\n"));
  const created = await createPage("搜索页甲");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openEditor(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("特征值");
    await waitSaved(page, created.id, ["特征值"]);
    await page.keyboard.press("Control+k");
    const dialog = page.getByRole("dialog", { name: "搜索" });
    await dialog.waitFor();
    await page.getByText("输入关键字", { exact: true }).waitFor();
    await dialog.getByLabel("搜索").fill("特征值");
    await dialog.getByText("搜索页甲").waitFor();
    await dialog.getByText("特征值.txt").first().waitFor();
    await dialog.getByText("特征值", { exact: true }).waitFor();
    const fileHit = dialog.getByRole("option").filter({ hasText: "特征值.txt" }).first();
    const fileHref = await fileHit.getAttribute("href");
    assert.ok(fileHref && fileHref.startsWith("#/files/"));
    await page.keyboard.press("Escape");
    await until(async () => (await page.locator("dialog[open]").count()) === 0, "search closed");
    await page.keyboard.type("键盘还在");
    await until(async () => (await page.locator(".bn-editor").innerText()).includes("键盘还在"), "typed after escape");
    await page.keyboard.press("Control+k");
    await dialog.waitFor();
    await dialog.getByLabel("搜索").fill("特征值");
    await fileHit.waitFor();
    await fileHit.click();
    await page.getByRole("heading", { level: 1, name: "资料库", exact: true }).waitFor();
    const current = page.locator("tr.is-current");
    await current.waitFor();
    assert.equal(await current.getAttribute("aria-current"), "true");
    assert.equal((await current.innerText()).includes("特征值.txt"), true);
  } finally {
    await page.close();
  }
});

test("标题和正文都命中的同一页只显示一条，并带上正文摘要", async () => {
  const created = await createPage("特征值笔记");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openEditor(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("正文里的特征值");
    await waitSaved(page, created.id, ["正文里的特征值"]);
    await page.keyboard.press("Control+k");
    const dialog = page.getByRole("dialog", { name: "搜索" });
    await dialog.waitFor();
    await dialog.getByLabel("搜索").fill("特征值");
    const hits = dialog.getByRole("option", { name: /特征值笔记/ });
    await dialog.getByRole("option", { name: /正文里的特征值/ }).waitFor();
    assert.equal(await hits.count(), 1);
    assert.equal((await hits.innerText()).includes("正文里的特征值"), true);
    assert.equal(await hits.getAttribute("href"), `#/library/${encodeURIComponent(created.id)}`);
  } finally {
    await page.close();
  }
});

test("搜索换了关键字后，回车不会打开上一批结果", async () => {
  const created = await createPage("搜索页乙");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openEditor(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("独有词甲");
    await waitSaved(page, created.id, ["独有词甲"]);
    await page.keyboard.press("Control+k");
    const dialog = page.getByRole("dialog", { name: "搜索" });
    await dialog.waitFor();
    const input = dialog.getByLabel("搜索");
    await input.fill("独有词甲");
    await dialog.getByText("搜索页乙").waitFor();
    const hash = await page.evaluate(() => location.hash);
    await input.fill("没有这个词zzz");
    await page.keyboard.press("Enter");
    await dialog.getByText("没有匹配", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => location.hash), hash);
    assert.equal(await page.locator("dialog[open]").count(), 1);
  } finally {
    await page.close();
  }
});

test("斜杠上传留着同一段里已有的文字", async () => {
  const created = await createPage("斜杠留字");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openEditor(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("留住原文/");
    const item = page.getByText("图片", { exact: true });
    await item.waitFor();
    const chooser = page.waitForEvent("filechooser");
    await item.click();
    const picked = await chooser;
    await picked.setFiles({ name: "keep.png", mimeType: "image/png", buffer: PNG });
    await waitSaved(page, created.id, ["keep.png", "留住原文"]);
    await page.reload();
    await page.getByText("留住原文", { exact: true }).waitFor();
    assert.equal(await page.locator(".file-block img").getAttribute("alt"), "keep.png");
  } finally {
    await page.close();
  }
});

test("斜杠菜单的图片项会打开文件选择并插入图片", async () => {
  const created = await createPage("斜杠文件");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openEditor(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("/");
    const item = page.getByText("图片", { exact: true });
    await item.waitFor();
    const chooser = page.waitForEvent("filechooser");
    await item.click();
    const picked = await chooser;
    await picked.setFiles({ name: "slash.png", mimeType: "image/png", buffer: PNG });
    await waitSaved(page, created.id, ["slash.png"]);
    await page.reload();
    const image = page.locator(".file-block img");
    await image.waitFor();
    assert.equal(await image.getAttribute("alt"), "slash.png");
  } finally {
    await page.close();
  }
});

test("打字抢在正文就绪快照前，仍会保存这段字", async () => {
  const created = await createPage("抢跑页");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.addInitScript(() => {
      const Native = window.MessageChannel;
      const queued = [];
      window.__effectsReleased = false;
      window.__releaseEffects = () => {
        window.__effectsReleased = true;
        const jobs = queued.splice(0);
        for (const job of jobs) {
          job();
        }
      };
      window.MessageChannel = function PatchedMessageChannel() {
        const channel = new Native();
        const orig = channel.port2.postMessage.bind(channel.port2);
        channel.port2.postMessage = (...args) => {
          if (!window.__effectsReleased && document.querySelector(".bn-editor")) {
            window.__effectsHeld = true;
            queued.push(() => orig(...args));
            return;
          }
          orig(...args);
        };
        return channel;
      };
    });
    await page.goto(`${server.origin}/#/library/${encodeURIComponent(created.id)}`, { waitUntil: "networkidle" });
    await page.locator(".bn-editor").waitFor();
    assert.equal(await page.evaluate(() => window.__effectsHeld === true), true);
    const typed = await page.evaluate(() => {
      const root = document.querySelector(".bn-editor");
      if (!(root instanceof HTMLElement)) {
        return "missing";
      }
      const target = root.querySelector("[contenteditable='true']");
      const field = target instanceof HTMLElement ? target : root;
      field.focus();
      const inserted = document.execCommand("insertText", false, "抢跑词");
      return `${inserted ? "ok" : "fail"}:${root.innerText}`;
    });
    assert.equal(typed.includes("抢跑词"), true, typed);
    assert.equal(JSON.stringify(await getBlocks(created.id)).includes("抢跑词"), false);
    await page.evaluate(() => window.__releaseEffects());
    await until(async () => {
      if ((await page.getByText("已保存", { exact: true }).count()) === 0) {
        return false;
      }
      return JSON.stringify(await getBlocks(created.id)).includes("抢跑词");
    }, "saved 抢跑词", 4000);
  } finally {
    await page.close();
  }
});
