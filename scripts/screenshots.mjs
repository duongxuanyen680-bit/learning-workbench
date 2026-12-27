import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { launchBrowser } from "./browser.mjs";
import { startLocalWorker } from "./local-worker.mjs";
import { createTestArtifactsDir, runNpm } from "./test-helpers.mjs";

const artifactsDir = createTestArtifactsDir("screenshots");
const outDir = path.join(artifactsDir, "shots");
const notionRefPath = process.env.WORKBENCH_NOTION_REF || "";

function buildWeb() {
  runNpm(["run", "build", "-w", "@workbench/web"], {
    cwd: process.cwd(),
    stdio: "inherit",
    env: { ...process.env, CI: "1" },
  });
}

async function seedPage(origin, title, parentId) {
  const response = await fetch(`${origin}/api/pages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, icon: null, parentId }),
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return response.json();
}

async function putBlocks(origin, pageId, upserts) {
  const response = await fetch(`${origin}/api/pages/${pageId}/blocks`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ upserts, deletes: [] }),
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return response.json();
}

function assertInside(box, viewport, label) {
  if (!box) {
    throw new Error(`${label} has no box`);
  }
  const right = box.x + box.width;
  const bottom = box.y + box.height;
  if (box.x < -1 || box.y < -1 || right > viewport.width + 1 || bottom > viewport.height + 1) {
    throw new Error(`${label} outside ${viewport.width}x${viewport.height}: ${JSON.stringify(box)}`);
  }
  return box;
}

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAFAAAAAwCAIAAAAJh2qgAAAAUUlEQVR4nO3PAQ0AIAzAsDvBv0tcnGS0CrY5n5nXAdsM1xmuM1xnuM5wneE6w3WG6wzXGa4zXGe4znCd4TrDdYbrDNcZrjNcZ7jOcJ3hOsN1F6xbc0y43RSHAAAAAElFTkSuQmCC",
  "base64",
);
const OFFICE_ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

function onePagePdf() {
  const stream = "0.12 0.12 0.12 rg\n16 16 100 50 re\nf\n";
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 140 90] /Contents 4 0 R /Resources << >> >>\nendobj\n",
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

async function uploadReady(origin, name, type, bytes) {
  const reserved = await fetch(`${origin}/api/files`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, contentType: type, byteCount: bytes.length }),
  });
  if (!reserved.ok) {
    throw new Error(await reserved.text());
  }
  const slot = await reserved.json();
  if (typeof slot.uploadPath !== "string" || slot.uploadPath.includes("://")) {
    throw new Error(`upload path ${slot.uploadPath}`);
  }
  const put = await fetch(`${origin}${slot.uploadPath}`, { method: "PUT", body: bytes });
  if (!put.ok) {
    throw new Error(await put.text());
  }
  return slot;
}

async function dropFiles(page, selector, files) {
  const prevented = await page.locator(selector).evaluate((element, payload) => {
    const transfer = new DataTransfer();
    for (const item of payload) {
      transfer.items.add(new File([Uint8Array.from(item.bytes)], item.name, { type: item.type }));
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
  }, files.map((file) => ({ name: file.name, type: file.type, bytes: [...file.bytes] })));
  if (!prevented) {
    throw new Error(`drop on ${selector} was not handled`);
  }
}

async function waitForText(check, message) {
  const deadline = Date.now() + 20000;
  let last = null;
  while (Date.now() < deadline) {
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

async function postJson(origin, path, body, status = 200) {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status !== status) {
    throw new Error(await response.text());
  }
  return response.json();
}

async function putJson(origin, path, body) {
  const response = await fetch(`${origin}${path}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return response.json();
}

async function shootTables() {
  buildWeb();
  const server = await startLocalWorker();
  const browser = await launchBrowser();
  const qaDir = path.join(artifactsDir, "qa");
  await mkdir(qaDir, { recursive: true });
  try {
    const created = await seedPage(server.origin, "整页表格", null);
    const database = await postJson(server.origin, "/api/databases", { pageId: created.id, placement: "page" }, 201);
    const text = await postJson(server.origin, `/api/databases/${database.id}/properties`, { name: "要点", type: "text" }, 201);
    const number = await postJson(server.origin, `/api/databases/${database.id}/properties`, { name: "题量", type: "number" }, 201);
    const select = await postJson(
      server.origin,
      `/api/databases/${database.id}/properties`,
      { name: "科目", type: "select", options: [{ name: "数学" }, { name: "英语" }] },
      201,
    );
    const date = await postJson(server.origin, `/api/databases/${database.id}/properties`, { name: "日期", type: "date" }, 201);
    const check = await postJson(server.origin, `/api/databases/${database.id}/properties`, { name: "完成", type: "checkbox" }, 201);
    const mathOption = select.options.find((option) => option.name === "数学");
    const englishOption = select.options.find((option) => option.name === "英语");
    if (!mathOption || !englishOption) {
      throw new Error("missing select option");
    }
    const samples = [
      ["每日复习计划", "先看错题", 12, mathOption.id, "2026-10-24", true],
      ["政治资料", "提纲两页", 8, englishOption.id, "2026-10-22", false],
      ["英语阅读", "一篇精读", 5, englishOption.id, "2026-10-20", false],
    ];
    for (const [title, note, count, optionId, when, done] of samples) {
      const row = await postJson(server.origin, `/api/databases/${database.id}/rows`, { title }, 201);
      await putJson(server.origin, `/api/databases/${database.id}/rows/${row.id}/cells`, { propertyId: text.id, value: note });
      await putJson(server.origin, `/api/databases/${database.id}/rows/${row.id}/cells`, { propertyId: number.id, value: count });
      await putJson(server.origin, `/api/databases/${database.id}/rows/${row.id}/cells`, { propertyId: select.id, value: optionId });
      await putJson(server.origin, `/api/databases/${database.id}/rows/${row.id}/cells`, { propertyId: date.id, value: when });
      await putJson(server.origin, `/api/databases/${database.id}/rows/${row.id}/cells`, { propertyId: check.id, value: done });
    }

    const wide = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", reducedMotion: "reduce" });
    const widePage = await wide.newPage();
    await widePage.goto(`${server.origin}/#/library/${encodeURIComponent(created.id)}`, { waitUntil: "networkidle" });
    await widePage.locator(".db-scroll").waitFor();
    await widePage.getByRole("link", { name: "每日复习计划", exact: true }).waitFor();
    await widePage.screenshot({ path: path.join(qaDir, "table-1280.png") });

    await widePage.getByRole("button", { name: "要点 每日复习计划" }).click();
    const editor = widePage.getByLabel("要点 每日复习计划");
    await editor.waitFor();
    await editor.evaluate((element) => {
      if (element instanceof HTMLElement) {
        element.focus({ focusVisible: true });
      }
    });
    await widePage.mouse.move(24, 24);
    await widePage.screenshot({ path: path.join(qaDir, "table-edit-1280.png") });
    await widePage.keyboard.press("Escape");

    await widePage.getByRole("button", { name: "筛选", exact: true }).click();
    await widePage.getByRole("menuitem", { name: "科目", exact: true }).click();
    const filter = widePage.getByRole("dialog", { name: "添加筛选条件" });
    await filter.getByRole("button", { name: "添加", exact: true }).waitFor();
    await filter.getByRole("button", { name: "返回", exact: true }).waitFor();
    await widePage.screenshot({ path: path.join(qaDir, "table-filter-1280.png") });
    await filter.getByRole("button", { name: "返回", exact: true }).click();
    await widePage.keyboard.press("Escape");
    await widePage.getByRole("menu", { name: "筛选" }).waitFor({ state: "detached" });
    await wide.close();

    const dark = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark", reducedMotion: "reduce" });
    const darkPage = await dark.newPage();
    await darkPage.goto(`${server.origin}/#/library/${encodeURIComponent(created.id)}`, { waitUntil: "networkidle" });
    await darkPage.getByRole("link", { name: "每日复习计划", exact: true }).waitFor();
    await darkPage.screenshot({ path: path.join(qaDir, "table-dark.png") });
    await dark.close();

    const narrow = await browser.newContext({ viewport: { width: 560, height: 800 }, colorScheme: "light", reducedMotion: "reduce" });
    const narrowPage = await narrow.newPage();
    await narrowPage.goto(`${server.origin}/#/library/${encodeURIComponent(created.id)}`, { waitUntil: "networkidle" });
    await narrowPage.getByRole("button", { name: "打开侧栏", exact: true }).waitFor();
    await narrowPage.getByRole("link", { name: "每日复习计划", exact: true }).waitFor();
    const viewport = { width: 560, height: 800 };
    assertInside(await narrowPage.locator(".db-scroll").boundingBox(), viewport, "table");
    assertInside(await narrowPage.getByRole("button", { name: "新建", exact: true }).boundingBox(), viewport, "create");
    assertInside(await narrowPage.getByRole("columnheader", { name: "名称", exact: true }).boundingBox(), viewport, "name");
    const pageOverflow = await narrowPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (pageOverflow > 1) {
      throw new Error(`page overflows by ${pageOverflow}`);
    }
    await narrowPage.screenshot({ path: path.join(qaDir, "table-560.png") });
    await narrow.close();

    const inlineHost = await seedPage(server.origin, "极限笔记", null);
    const inlineDb = await postJson(server.origin, "/api/databases", { pageId: inlineHost.id, placement: "inline" }, 201);
    const inlineRow = await postJson(server.origin, `/api/databases/${inlineDb.id}/rows`, { title: "正弦极限" }, 201);
    await putJson(server.origin, `/api/databases/${inlineDb.id}/rows/${inlineRow.id}/cells`, {
      propertyId: (await postJson(server.origin, `/api/databases/${inlineDb.id}/properties`, { name: "要点", type: "text" }, 201)).id,
      value: "x 趋近于 0",
    });
    await putJson(server.origin, `/api/pages/${inlineHost.id}/blocks`, {
      upserts: [
        {
          id: "shot-intro",
          parentBlockId: null,
          sortKey: "a0",
          type: "paragraph",
          props: {},
          content: [{ type: "text", text: "今天先看极限，再做五道题。", styles: {} }],
          baseVersion: null,
        },
        {
          id: "shot-db",
          parentBlockId: null,
          sortKey: "a1",
          type: "databaseBlock",
          props: { databaseId: inlineDb.id },
          content: null,
          baseVersion: null,
        },
      ],
      deletes: [],
    });
    const inline = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", reducedMotion: "reduce" });
    const inlinePage = await inline.newPage();
    await inlinePage.goto(`${server.origin}/#/library/${encodeURIComponent(inlineHost.id)}`, { waitUntil: "networkidle" });
    await inlinePage.getByText("今天先看极限，再做五道题。", { exact: true }).waitFor();
    await inlinePage.getByRole("link", { name: "正弦极限", exact: true }).waitFor();
    await inlinePage.screenshot({ path: path.join(qaDir, "table-inline-1280.png") });
    await inline.close();

    const bulkHost = await seedPage(server.origin, "千行表", null);
    const bulk = await postJson(server.origin, "/api/databases", { pageId: bulkHost.id, placement: "page" }, 201);
    const order = await postJson(server.origin, `/api/databases/${bulk.id}/properties`, { name: "序号", type: "number" }, 201);
    for (let index = 1; index <= 1000; index += 1) {
      const row = await postJson(server.origin, `/api/databases/${bulk.id}/rows`, { title: `行 ${String(index).padStart(4, "0")}` }, 201);
      await putJson(server.origin, `/api/databases/${bulk.id}/rows/${row.id}/cells`, { propertyId: order.id, value: index });
    }
    await putJson(server.origin, `/api/databases/${bulk.id}/view`, {
      filters: [],
      sorts: [{ propertyId: order.id, direction: "asc" }],
    });
    const bulkContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", reducedMotion: "reduce" });
    const bulkPage = await bulkContext.newPage();
    await bulkPage.goto(`${server.origin}/#/library/${encodeURIComponent(bulkHost.id)}`, { waitUntil: "networkidle" });
    await bulkPage.locator(".db-scroll").getByRole("link", { name: /^行 \d{4}$/ }).first().waitFor();
    const loaded = await bulkPage.locator(".db-scroll").evaluate(async (element) => {
      const deadline = performance.now() + 30000;
      while (element.dataset.rowCount !== "1000" && performance.now() < deadline) {
        element.scrollTop = element.scrollHeight;
        await new Promise((resolve) => {
          requestAnimationFrame(() => resolve());
        });
      }
      element.scrollTop = element.scrollHeight;
      await new Promise((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      return element.dataset.rowCount ?? "";
    });
    if (loaded !== "1000") {
      throw new Error(`row count ${loaded}`);
    }
    await bulkPage.locator(".db-scroll").getByRole("link", { name: "行 1000", exact: true }).waitFor();
    await bulkPage.screenshot({ path: path.join(qaDir, "table-1000-1280.png") });
    await bulkContext.close();

    if (notionRefPath && existsSync(notionRefPath)) {
      const ref = await readFile(notionRefPath);
      const tableShot = await readFile(path.join(qaDir, "table-1280.png"));
      const compare = await browser.newContext({ viewport: { width: 2400, height: 900 }, colorScheme: "light" });
      const comparePage = await compare.newPage();
      await comparePage.setContent(`<!doctype html>
      <meta charset="utf-8">
      <style>
        html, body { margin: 0; background: #fff; }
        .row { display: flex; align-items: flex-start; gap: 12px; width: max-content; background: #fff; }
        img { height: 800px; width: auto; display: block; }
      </style>
      <div class="row">
        <img alt="" src="data:image/png;base64,${ref.toString("base64")}">
        <img alt="" src="data:image/png;base64,${tableShot.toString("base64")}">
      </div>`);
      await comparePage.locator(".row").screenshot({ path: path.join(qaDir, "compare-table.png") });
      await compare.close();
    }
  } finally {
    await browser.close();
    await server.stop();
  }
}

function localDay() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return {
    key: `${now.getFullYear()}-${month}-${day}`,
    heading: `${now.getFullYear()}年${now.getMonth() + 1}月`,
  };
}

function viewBody(extra) {
  return {
    filters: [],
    sorts: [],
    type: "table",
    groupPropertyId: null,
    coverPropertyId: null,
    datePropertyId: null,
    filter: null,
    ...extra,
  };
}

async function uploadId(origin, name, type, bytes) {
  const reserved = await postJson(origin, "/api/files", { name, contentType: type, byteCount: bytes.length }, 201);
  const put = await fetch(`${origin}${reserved.uploadPath}`, { method: "PUT", body: bytes });
  if (!put.ok) {
    throw new Error(await put.text());
  }
  return reserved.id;
}

async function openLibrary(page, origin, pageId) {
  await page.goto(`${origin}/#/library/${encodeURIComponent(pageId)}`, { waitUntil: "networkidle" });
}

async function showView(page, label, ready) {
  await page.getByRole("button", { name: label, exact: true }).click();
  await page.getByRole("button", { name: label, pressed: true }).waitFor();
  await ready();
}

async function assertOneCreate(page) {
  const buttons = page.locator("main .primary");
  const count = await buttons.count();
  if (count !== 1) {
    throw new Error(`primary count ${count}`);
  }
  const text = (await buttons.first().innerText()).trim();
  if (text !== "新建") {
    throw new Error(`primary text ${text}`);
  }
}

async function assertNarrow(page) {
  const side = await page.locator(".side").evaluate((element) => {
    const style = getComputedStyle(element);
    return { position: style.position, visibility: style.visibility };
  });
  if (side.position !== "fixed" || side.visibility !== "hidden") {
    throw new Error(`sidebar ${JSON.stringify(side)}`);
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow > 1) {
    throw new Error(`page overflows by ${overflow}`);
  }
  const viewport = { width: 560, height: 800 };
  assertInside(await page.getByRole("button", { name: "新建", exact: true }).boundingBox(), viewport, "新建");
  assertInside(await page.getByRole("button", { name: "筛选", exact: true }).boundingBox(), viewport, "筛选");
}

async function paintOf(page) {
  return page.evaluate(() => {
    const body = getComputedStyle(document.body);
    const side = document.querySelector(".side");
    const sideStyle = side ? getComputedStyle(side) : null;
    return {
      bg: body.backgroundColor,
      color: body.color,
      side: sideStyle ? sideStyle.backgroundColor : "",
    };
  });
}

async function compareShot(browser, qaDir, name, sourceName = name) {
  if (!notionRefPath || !existsSync(notionRefPath) || !existsSync(path.join(qaDir, `${sourceName}-1280.png`))) return;
  const ref = await readFile(notionRefPath);
  const shot = await readFile(path.join(qaDir, `${sourceName}-1280.png`));
  const compare = await browser.newContext({ viewport: { width: 2400, height: 900 }, colorScheme: "light" });
  const comparePage = await compare.newPage();
  await comparePage.setContent(`<!doctype html>
    <meta charset="utf-8">
    <style>
      html, body { margin: 0; background: #fff; }
      .row { display: flex; align-items: flex-start; gap: 12px; width: max-content; background: #fff; }
      img { height: 800px; width: auto; display: block; }
    </style>
    <div class="row">
      <img alt="" src="data:image/png;base64,${ref.toString("base64")}">
      <img alt="" src="data:image/png;base64,${shot.toString("base64")}">
    </div>`);
  await comparePage.locator(".row").screenshot({ path: path.join(qaDir, `compare-${name}.png`) });
  await compare.close();
}

async function openAdvanced(page) {
  await page.getByRole("button", { name: "筛选", exact: true }).click();
  await page.getByRole("menuitem", { name: "高级筛选", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "高级筛选" });
  await dialog.waitFor();
  return dialog;
}

async function shootViews() {
  buildWeb();
  const server = await startLocalWorker();
  const browser = await launchBrowser();
  const qaDir = path.join(artifactsDir, "qa");
  const shotsDir = path.join(artifactsDir, "step6-shots");
  await mkdir(qaDir, { recursive: true });
  await mkdir(shotsDir, { recursive: true });
  const day = localDay();
  const views = [
    ["board", "看板"],
    ["list", "列表"],
    ["gallery", "画廊"],
    ["calendar", "日历"],
  ];
  try {
    const created = await seedPage(server.origin, "视图验收", null);
    const database = await postJson(server.origin, "/api/databases", { pageId: created.id, placement: "page" }, 201);
    const subject = await postJson(
      server.origin,
      `/api/databases/${database.id}/properties`,
      { name: "科目", type: "select", options: [{ name: "数学" }, { name: "英语" }, { name: "物理" }] },
      201,
    );
    const cover = await postJson(server.origin, `/api/databases/${database.id}/properties`, { name: "封面", type: "file" }, 201);
    const date = await postJson(server.origin, `/api/databases/${database.id}/properties`, { name: "日期", type: "date" }, 201);
    const math = subject.options.find((option) => option.name === "数学");
    const english = subject.options.find((option) => option.name === "英语");
    if (!math || !english) {
      throw new Error("missing subject option");
    }
    const fileId = await uploadId(server.origin, "封面.png", "image/png", TINY_PNG);
    const first = await postJson(server.origin, `/api/databases/${database.id}/rows`, { title: "函数" }, 201);
    const second = await postJson(server.origin, `/api/databases/${database.id}/rows`, { title: "阅读" }, 201);
    await putJson(server.origin, `/api/databases/${database.id}/rows/${first.id}/cells`, { propertyId: subject.id, value: math.id });
    await putJson(server.origin, `/api/databases/${database.id}/rows/${second.id}/cells`, { propertyId: subject.id, value: english.id });
    await putJson(server.origin, `/api/databases/${database.id}/rows/${first.id}/cells`, { propertyId: cover.id, value: fileId });
    await putJson(server.origin, `/api/databases/${database.id}/rows/${first.id}/cells`, { propertyId: date.id, value: day.key });
    await putJson(
      server.origin,
      `/api/databases/${database.id}/view`,
      viewBody({
        type: "board",
        groupPropertyId: subject.id,
        coverPropertyId: cover.id,
        datePropertyId: date.id,
      }),
    );

    async function ready(page, label) {
      if (label === "日历") {
        await page.getByText(day.heading, { exact: true }).waitFor();
        const card = page.getByRole("region", { name: day.key }).getByRole("link", { name: "函数", exact: true });
        await card.waitFor();
        await card.scrollIntoViewIfNeeded();
        return;
      }
      if (label === "画廊") {
        await page.locator("img.db-cover").first().waitFor();
      }
      await page.getByRole("region", { name: "数学" }).getByRole("link", { name: "函数", exact: true }).waitFor();
      await page.getByRole("region", { name: "英语" }).waitFor();
    }

    async function capture(context, suffix, narrow) {
      const page = await context.newPage();
      await openLibrary(page, server.origin, created.id);
      await page.getByRole("button", { name: "看板", exact: true }).waitFor();
      for (const [name, label] of views) {
        await showView(page, label, () => ready(page, label));
        await assertOneCreate(page);
        if (narrow) {
          await assertNarrow(page);
          if (label === "看板") {
            const metrics = await page.locator(".db-board").evaluate((element) => ({
              scroll: element.scrollWidth,
              client: element.clientWidth,
            }));
            if (metrics.scroll <= metrics.client) {
              throw new Error(`board does not scroll ${JSON.stringify(metrics)}`);
            }
          }
        }
        if (suffix === "dark") {
          const paint = await paintOf(page);
          if (paint.bg !== "rgb(14, 19, 26)" || paint.color !== "rgb(255, 255, 255)" || paint.side !== "rgb(23, 28, 36)") {
            throw new Error(`dark paint ${JSON.stringify(paint)}`);
          }
          if (label === "画廊" && (await page.locator("img.db-cover").count()) < 1) {
            throw new Error("gallery dark lost the cover");
          }
        }
        await page.screenshot({ path: path.join(qaDir, `${name}-${suffix}.png`) });
      }
      await context.close();
    }

    const wide = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", reducedMotion: "reduce" });
    await capture(wide, "1280", false);
    const dark = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark", reducedMotion: "reduce" });
    await capture(dark, "dark", false);
    const narrow = await browser.newContext({ viewport: { width: 560, height: 800 }, colorScheme: "light", reducedMotion: "reduce" });
    await capture(narrow, "560", true);
    for (const [name] of views) {
      await compareShot(browser, qaDir, name);
    }

    const filterHost = await seedPage(server.origin, "筛选验收", null);
    const filterDb = await postJson(server.origin, "/api/databases", { pageId: filterHost.id, placement: "page" }, 201);
    const amount = await postJson(server.origin, `/api/databases/${filterDb.id}/properties`, { name: "数量", type: "number" }, 201);
    const sample = await postJson(server.origin, `/api/databases/${filterDb.id}/rows`, { title: "甲" }, 201);
    await putJson(server.origin, `/api/databases/${filterDb.id}/rows/${sample.id}/cells`, { propertyId: amount.id, value: 9 });
    const filterPage = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", reducedMotion: "reduce" })).newPage();
    await openLibrary(filterPage, server.origin, filterHost.id);
    await filterPage.getByRole("link", { name: "甲", exact: true }).waitFor();
    const emptyDialog = await openAdvanced(filterPage);
    await emptyDialog.getByText("可以把条件分组。组与组之间选满足全部，或满足任一。").waitFor();
    if ((await emptyDialog.locator(".db-group").count()) !== 0) {
      throw new Error("empty advanced dialog already has a group");
    }
    await emptyDialog.getByRole("button", { name: "添加一组", exact: true }).waitFor();
    await emptyDialog.getByRole("button", { name: "取消", exact: true }).waitFor();
    await emptyDialog.getByRole("button", { name: "保存", exact: true }).waitFor();
    await filterPage.screenshot({ path: path.join(qaDir, "6d-advanced-empty-1280.png") });
    await emptyDialog.getByRole("button", { name: "取消", exact: true }).click();
    await emptyDialog.waitFor({ state: "detached" });
    await filterPage.getByRole("button", { name: "筛选", exact: true }).click();
    await filterPage.getByRole("menuitem", { name: "数量", exact: true }).click();
    await filterPage.getByLabel("条件 1 操作", { exact: true }).selectOption("gt");
    await filterPage.getByLabel("条件 1 值", { exact: true }).fill("0");
    await filterPage.getByRole("button", { name: "添加", exact: true }).click();
    await filterPage.getByRole("button", { name: "数量 大于 0", exact: true }).waitFor();
    const filledDialog = await openAdvanced(filterPage);
    await filledDialog.getByText("可以把条件分组。组与组之间选满足全部，或满足任一。").waitFor();
    if ((await filledDialog.getByLabel("第1层 条件 1 值").inputValue()) !== "0") {
      throw new Error("advanced dialog dropped the toolbar filter");
    }
    await filterPage.screenshot({ path: path.join(qaDir, "6d-advanced-filled-1280.png") });
    await filledDialog.getByRole("button", { name: "取消", exact: true }).click();
    await putJson(
      server.origin,
      `/api/databases/${filterDb.id}/view`,
      viewBody({
        filter: {
          op: "or",
          items: [
            { propertyId: amount.id, operator: "gt", value: 8 },
            {
              op: "and",
              items: [
                { propertyId: amount.id, operator: "gt", value: 2 },
                { op: "and", items: [{ propertyId: amount.id, operator: "lt", value: 6 }] },
              ],
            },
          ],
        },
      }),
    );
    await filterPage.reload({ waitUntil: "networkidle" });
    const nested = await openAdvanced(filterPage);
    if ((await nested.locator(".db-group").count()) !== 3) {
      throw new Error(`filter layers ${await nested.locator(".db-group").count()}`);
    }
    await nested.getByRole("button", { name: "满足全部", exact: true }).first().waitFor();
    await nested.getByRole("button", { name: "满足任一", exact: true }).first().waitFor();
    const layerBoxes = await nested.locator(".db-group").evaluateAll((nodes) =>
      nodes.map((node) => {
        const box = node.getBoundingClientRect();
        return { top: box.top, bottom: box.bottom };
      }),
    );
    const viewportHeight = 800;
    if (layerBoxes.some((box) => box.top < 0 || box.bottom > viewportHeight)) {
      throw new Error(`filter layers outside viewport ${JSON.stringify(layerBoxes)}`);
    }
    const dialogPaint = await nested.evaluate((element) => {
      const style = getComputedStyle(element);
      return { bg: style.backgroundColor, shadow: style.boxShadow, radius: style.borderRadius };
    });
    if (dialogPaint.bg !== "rgb(255, 255, 255)" || !dialogPaint.shadow.includes("rgba(31, 31, 31, 0.05)") || dialogPaint.radius !== "12px") {
      throw new Error(`filter dialog paint ${JSON.stringify(dialogPaint)}`);
    }
    await filterPage.screenshot({ path: path.join(qaDir, "filter-1280.png") });
    await filterPage.context().close();

    const alignHost = await seedPage(server.origin, "列对齐", null);
    const alignDb = await postJson(server.origin, "/api/databases", { pageId: alignHost.id, placement: "page" }, 201);
    const countProp = await postJson(server.origin, `/api/databases/${alignDb.id}/properties`, { name: "题量", type: "number" }, 201);
    const alignDate = await postJson(server.origin, `/api/databases/${alignDb.id}/properties`, { name: "日期", type: "date" }, 201);
    const alignRow = await postJson(server.origin, `/api/databases/${alignDb.id}/rows`, { title: "甲" }, 201);
    await putJson(server.origin, `/api/databases/${alignDb.id}/rows/${alignRow.id}/cells`, { propertyId: countProp.id, value: 12 });
    await putJson(server.origin, `/api/databases/${alignDb.id}/rows/${alignRow.id}/cells`, { propertyId: alignDate.id, value: "2026-10-24" });
    const alignContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", reducedMotion: "reduce" });
    const alignPage = await alignContext.newPage();
    await openLibrary(alignPage, server.origin, alignHost.id);
    await alignPage.getByRole("button", { name: "题量 甲", exact: true }).waitFor();
    async function edge(locator) {
      return locator.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const text = range.getBoundingClientRect();
        const host = element.getBoundingClientRect();
        return { rightGap: host.right - text.right, align: getComputedStyle(element).textAlign };
      });
    }
    const numberHead = await edge(alignPage.getByRole("columnheader", { name: "题量", exact: true }).locator("button"));
    const numberCell = await edge(alignPage.getByRole("button", { name: "题量 甲", exact: true }));
    const dateHead = await edge(alignPage.getByRole("columnheader", { name: "日期", exact: true }).locator("button"));
    const dateCell = await edge(alignPage.getByRole("button", { name: "日期 甲", exact: true }));
    for (const [name, head, cell] of [
      ["题量", numberHead, numberCell],
      ["日期", dateHead, dateCell],
    ]) {
      if (head.align !== "right" || cell.align !== "right" || Math.abs(head.rightGap - cell.rightGap) > 2) {
        throw new Error(`${name} align ${JSON.stringify({ head, cell })}`);
      }
    }
    await alignPage.screenshot({ path: path.join(qaDir, "6d-table-align-1280.png") });
    await alignContext.close();

    const boardHost = await seedPage(server.origin, "看板空态", null);
    const boardDb = await postJson(server.origin, "/api/databases", { pageId: boardHost.id, placement: "page" }, 201);
    const status = await postJson(
      server.origin,
      `/api/databases/${boardDb.id}/properties`,
      {
        name: "状态",
        type: "status",
        options: [
          { name: "待办", group: "todo" },
          { name: "完成", group: "done" },
        ],
      },
      201,
    );
    const boardRow = await postJson(server.origin, `/api/databases/${boardDb.id}/rows`, { title: "甲" }, 201);
    await putJson(server.origin, `/api/databases/${boardDb.id}/rows/${boardRow.id}/cells`, {
      propertyId: status.id,
      value: status.options[0].id,
    });
    await putJson(server.origin, `/api/databases/${boardDb.id}/view`, viewBody({ type: "board" }));
    const boardContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", reducedMotion: "reduce" });
    const boardPage = await boardContext.newPage();
    await openLibrary(boardPage, server.origin, boardHost.id);
    await boardPage.getByRole("button", { name: "看板", pressed: true }).waitFor();
    await boardPage.getByText("先在上面的分组里选一个单选或状态，列才会出现。", { exact: true }).waitFor();
    await boardPage.getByLabel("分组").waitFor();
    if ((await boardPage.locator(".db-bcard").count()) !== 0 || (await boardPage.getByRole("link", { name: "甲", exact: true }).count()) !== 0) {
      throw new Error("ungrouped board still shows a card");
    }
    await boardPage.screenshot({ path: path.join(qaDir, "6d-board-nogroup-1280.png") });
    await boardContext.close();

    const titleHost = await seedPage(server.origin, "标题把手", null);
    await putBlocks(server.origin, titleHost.id, [
      {
        id: "shot-grip",
        parentBlockId: null,
        sortKey: "a0",
        type: "paragraph",
        props: {},
        content: [{ type: "text", text: "这句用来对照把手", styles: {} }],
        baseVersion: null,
      },
    ]);
    const titleContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", reducedMotion: "reduce" });
    const titlePage = await titleContext.newPage();
    await openLibrary(titlePage, server.origin, titleHost.id);
    await titlePage.getByText("这句用来对照把手", { exact: true }).waitFor();
    await titlePage.mouse.move(8, 8);
    await titlePage.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    await titlePage.getByLabel("页面标题").hover();
    const grip = await titlePage.locator(".title-row .page-handle .grip").boundingBox();
    const gripOpacity = await titlePage.locator(".title-row .page-handle").evaluate((element) => getComputedStyle(element).opacity);
    if (gripOpacity !== "1" || !grip || grip.width < 20 || grip.height < 20) {
      throw new Error(`title grip ${gripOpacity} ${JSON.stringify(grip)}`);
    }
    await titlePage.screenshot({ path: path.join(qaDir, "6d-title-hover-1280.png") });
    await titleContext.close();

    const names = [
      ...views.flatMap(([name]) => [`${name}-1280.png`, `${name}-dark.png`, `${name}-560.png`, `compare-${name}.png`]),
      "filter-1280.png",
      "6d-advanced-empty-1280.png",
      "6d-advanced-filled-1280.png",
      "6d-table-align-1280.png",
      "6d-board-nogroup-1280.png",
      "6d-title-hover-1280.png",
    ];
    for (const name of names) {
      const src = path.join(qaDir, name);
      if (existsSync(src)) await copyFile(src, path.join(shotsDir, name));
    }
  } finally {
    await browser.close();
    await server.stop();
  }
}

async function chooseLabeled(page, locator, label) {
  await locator.selectOption({ label });
  const selected = await locator.evaluate((node) => node.options[node.selectedIndex]?.label ?? "");
  if (selected !== label) {
    throw new Error(`未选中 ${label}`);
  }
}

async function hitText(page, box) {
  return page.evaluate((point) => {
    const node = document.elementFromPoint(point.x, point.y);
    const element = node instanceof Element ? node : null;
    const control = element?.closest("button, a, input, select, textarea");
    return (control ?? element)?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
}

async function assertDarkPaint(page) {
  const paint = await paintOf(page);
  if (paint.bg !== "rgb(14, 19, 26)" || paint.color !== "rgb(255, 255, 255)" || paint.side !== "rgb(23, 28, 36)") {
    throw new Error(`dark paint ${JSON.stringify(paint)}`);
  }
}

async function shootStep7() {
  buildWeb();
  const server = await startLocalWorker();
  const browser = await launchBrowser();
  const qaDir = path.join(artifactsDir, "qa");
  const shotsDir = path.join(artifactsDir, "step7-shots");
  await mkdir(qaDir, { recursive: true });
  await mkdir(shotsDir, { recursive: true });
  const wide = { width: 1280, height: 800 };
  const narrow = { width: 560, height: 800 };
  try {
    const course = await seedPage(server.origin, "课程关联", null);
    const book = await seedPage(server.origin, "教材库", null);
    const courseDb = await postJson(server.origin, "/api/databases", { pageId: course.id, placement: "page" }, 201);
    const bookDb = await postJson(server.origin, "/api/databases", { pageId: book.id, placement: "page" }, 201);
    const score = await postJson(server.origin, `/api/databases/${bookDb.id}/properties`, { name: "分数", type: "number" }, 201);
    const fnRow = await postJson(server.origin, `/api/databases/${bookDb.id}/rows`, { title: "函数" }, 201);
    const limitRow = await postJson(server.origin, `/api/databases/${bookDb.id}/rows`, { title: "极限" }, 201);
    await putJson(server.origin, `/api/databases/${bookDb.id}/rows/${fnRow.id}/cells`, { propertyId: score.id, value: 12 });
    await putJson(server.origin, `/api/databases/${bookDb.id}/rows/${limitRow.id}/cells`, { propertyId: score.id, value: 8 });
    const link = await postJson(
      server.origin,
      `/api/databases/${courseDb.id}/properties`,
      { name: "教材", type: "relation", relation: { targetDatabaseId: bookDb.id, twoWay: true } },
      201,
    );
    await postJson(
      server.origin,
      `/api/databases/${courseDb.id}/properties`,
      {
        name: "总分",
        type: "rollup",
        rollup: { relationPropertyId: link.id, targetPropertyId: score.id, fn: "sum" },
      },
      201,
    );
    const monday = await postJson(server.origin, `/api/databases/${courseDb.id}/rows`, { title: "周一复习" }, 201);
    await putJson(server.origin, `/api/databases/${courseDb.id}/rows/${monday.id}/cells`, {
      propertyId: link.id,
      value: [fnRow.id, limitRow.id],
    });

    const formulaHost = await seedPage(server.origin, "公式预览", null);
    const formulaDb = await postJson(server.origin, "/api/databases", { pageId: formulaHost.id, placement: "page" }, 201);
    const amount = await postJson(server.origin, `/api/databases/${formulaDb.id}/properties`, { name: "题量", type: "number" }, 201);
    const sample = await postJson(server.origin, `/api/databases/${formulaDb.id}/rows`, { title: "样例" }, 201);
    await putJson(server.origin, `/api/databases/${formulaDb.id}/rows/${sample.id}/cells`, { propertyId: amount.id, value: -8 });

    const columnHost = await seedPage(server.origin, "分栏笔记", null);
    await putBlocks(server.origin, columnHost.id, [
      { id: "col-list", parentBlockId: null, sortKey: "a0", type: "columnList", props: {}, content: null, baseVersion: null },
      { id: "col-left", parentBlockId: "col-list", sortKey: "a0", type: "column", props: {}, content: null, baseVersion: null },
      { id: "col-right", parentBlockId: "col-list", sortKey: "a1", type: "column", props: {}, content: null, baseVersion: null },
      {
        id: "col-left-text",
        parentBlockId: "col-left",
        sortKey: "a0",
        type: "paragraph",
        props: {},
        content: [{ type: "text", text: "左栏先看错题", styles: {} }],
        baseVersion: null,
      },
      {
        id: "col-right-text",
        parentBlockId: "col-right",
        sortKey: "a0",
        type: "paragraph",
        props: {},
        content: [{ type: "text", text: "右栏再做五道题", styles: {} }],
        baseVersion: null,
      },
    ]);

    async function openRelation(context) {
      const page = await context.newPage();
      await openLibrary(page, server.origin, course.id);
      await page.getByRole("button", { name: "教材 周一复习 函数、极限" }).waitFor();
      await page.getByRole("cell", { name: "20", exact: true }).waitFor();
      await assertOneCreate(page);
      return page;
    }

    const relationContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    const relationPage = await openRelation(relationContext);
    await relationPage.screenshot({ path: path.join(qaDir, "relation-1280.png") });
    await relationContext.close();

    const relationDarkContext = await browser.newContext({ viewport: wide, colorScheme: "dark", reducedMotion: "reduce" });
    const relationDark = await openRelation(relationDarkContext);
    await assertDarkPaint(relationDark);
    const relationColor = await relationDark.getByRole("button", { name: "教材 周一复习 函数、极限" }).evaluate((element) => getComputedStyle(element).color);
    if (relationColor !== "rgb(255, 255, 255)") {
      throw new Error(`relation text ${relationColor}`);
    }
    await relationDark.screenshot({ path: path.join(qaDir, "relation-dark.png") });
    await relationDarkContext.close();

    const relationNarrowContext = await browser.newContext({ viewport: narrow, colorScheme: "light", reducedMotion: "reduce" });
    const relationNarrow = await openRelation(relationNarrowContext);
    await assertNarrow(relationNarrow);
    const relationButton = relationNarrow.getByRole("button", { name: "教材 周一复习 函数、极限" });
    const relationBox = assertInside(await relationButton.boundingBox(), narrow, "关联");
    if (relationBox.height < 44) {
      throw new Error(`关联热区 ${relationBox.height}`);
    }
    const relationHit = await hitText(relationNarrow, relationBox);
    if (!relationHit.includes("函数")) {
      throw new Error(`关联点中 ${relationHit}`);
    }
    await relationNarrow.screenshot({ path: path.join(qaDir, "relation-560.png") });
    await relationNarrowContext.close();

    async function openFormula(context) {
      const page = await context.newPage();
      await openLibrary(page, server.origin, formulaHost.id);
      await page.getByRole("link", { name: "样例", exact: true }).waitFor();
      await page.getByRole("button", { name: "新列", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "新列" });
      await dialog.waitFor();
      await dialog.getByLabel("列名").fill("绝对值");
      await chooseLabeled(page, dialog.getByLabel("列类型"), "公式");
      await dialog.getByLabel("公式").fill('abs(prop("题量"))');
      await dialog.locator(".db-result").filter({ hasText: /^8$/ }).waitFor();
      await dialog.getByText("算术。对数字取绝对值、四舍五入、最大最小和余数。", { exact: true }).waitFor();
      await assertOneCreate(page);
      return { page, dialog };
    }

    const formulaContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    const formulaOpened = await openFormula(formulaContext);
    await formulaOpened.page.screenshot({ path: path.join(qaDir, "formula-1280.png") });
    await formulaContext.close();

    const formulaDarkContext = await browser.newContext({ viewport: wide, colorScheme: "dark", reducedMotion: "reduce" });
    const formulaDark = await openFormula(formulaDarkContext);
    await assertDarkPaint(formulaDark.page);
    const dialogPaint = await formulaDark.dialog.evaluate((element) => {
      const style = getComputedStyle(element);
      return { bg: style.backgroundColor, color: style.color };
    });
    if (dialogPaint.bg !== "rgb(14, 19, 26)" || dialogPaint.color !== "rgb(255, 255, 255)") {
      throw new Error(`formula dialog ${JSON.stringify(dialogPaint)}`);
    }
    await formulaDark.page.screenshot({ path: path.join(qaDir, "formula-dark.png") });
    await formulaDarkContext.close();

    const formulaNarrowContext = await browser.newContext({ viewport: narrow, colorScheme: "light", reducedMotion: "reduce" });
    const formulaNarrow = await openFormula(formulaNarrowContext);
    const absChip = formulaNarrow.dialog.getByRole("button", { name: "abs", exact: true });
    await absChip.scrollIntoViewIfNeeded();
    const absBox = assertInside(await absChip.boundingBox(), narrow, "abs");
    if (absBox.height < 44) {
      throw new Error(`公式按钮热区 ${absBox.height}`);
    }
    const absHit = await hitText(formulaNarrow.page, absBox);
    if (absHit !== "abs") {
      throw new Error(`公式点中 ${absHit}`);
    }
    await formulaNarrow.dialog.evaluate((node) => {
      node.scrollTop = 0;
    });
    const preview = formulaNarrow.dialog.locator(".db-result");
    const previewBox = assertInside(await preview.boundingBox(), narrow, "预览");
    if ((await preview.innerText()).trim() !== "8") {
      throw new Error(`预览 ${(await preview.innerText()).trim()}`);
    }
    if (previewBox.height < 24) {
      throw new Error(`预览热区 ${previewBox.height}`);
    }
    await formulaNarrow.page.screenshot({ path: path.join(qaDir, "formula-560.png") });
    await formulaNarrowContext.close();

    async function openColumns(context) {
      const page = await context.newPage();
      await openLibrary(page, server.origin, columnHost.id);
      await page.getByText("左栏先看错题", { exact: true }).waitFor();
      await page.getByText("右栏再做五道题", { exact: true }).waitFor();
      await page.getByRole("button", { name: "加一栏", exact: true }).waitFor();
      return page;
    }

    function columnBoxes(page) {
      return page.locator(".column").evaluateAll((nodes) =>
        nodes.map((node) => {
          const box = node.getBoundingClientRect();
          return { x: box.x, y: box.y, width: box.width, height: box.height };
        }),
      );
    }

    const columnContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    const columnPage = await openColumns(columnContext);
    const sideBySide = await columnBoxes(columnPage);
    if (sideBySide.length !== 2 || sideBySide[1].x < sideBySide[0].x + 40) {
      throw new Error(`分栏并排 ${JSON.stringify(sideBySide)}`);
    }
    await columnPage.screenshot({ path: path.join(qaDir, "columns-1280.png") });
    await columnContext.close();

    const columnDarkContext = await browser.newContext({ viewport: wide, colorScheme: "dark", reducedMotion: "reduce" });
    const columnDark = await openColumns(columnDarkContext);
    await assertDarkPaint(columnDark);
    await columnDark.screenshot({ path: path.join(qaDir, "columns-dark.png") });
    await columnDarkContext.close();

    const columnNarrowContext = await browser.newContext({ viewport: narrow, colorScheme: "light", reducedMotion: "reduce" });
    const columnNarrow = await openColumns(columnNarrowContext);
    const stacked = await columnBoxes(columnNarrow);
    if (stacked.length !== 2 || stacked[1].y < stacked[0].y + 20 || Math.abs(stacked[1].x - stacked[0].x) > 24) {
      throw new Error(`分栏上下 ${JSON.stringify(stacked)}`);
    }
    const addColumn = columnNarrow.getByRole("button", { name: "加一栏", exact: true });
    const addBox = assertInside(await addColumn.boundingBox(), narrow, "加一栏");
    if (addBox.height < 44) {
      throw new Error(`加一栏热区 ${addBox.height}`);
    }
    const addHit = await hitText(columnNarrow, addBox);
    if (addHit !== "加一栏") {
      throw new Error(`加一栏点中 ${addHit}`);
    }
    const overflow = await columnNarrow.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflow > 1) {
      throw new Error(`分栏窄屏撑出 ${overflow}`);
    }
    await columnNarrow.screenshot({ path: path.join(qaDir, "columns-560.png") });
    await columnNarrowContext.close();

    await compareShot(browser, qaDir, "relation");
    await compareShot(browser, qaDir, "formula");
    await compareShot(browser, qaDir, "columns");

    const names = ["relation", "formula", "columns"].flatMap((name) => [
      `${name}-1280.png`,
      `${name}-dark.png`,
      `${name}-560.png`,
      `compare-${name}.png`,
    ]);
    for (const name of names) {
      const src = path.join(qaDir, name);
      if (existsSync(src)) await copyFile(src, path.join(shotsDir, name));
    }
  } finally {
    await browser.close();
    await server.stop();
  }
}

async function settleNarrow(page) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const hidden = await page.locator("nav.side").evaluate((node) => getComputedStyle(node).visibility === "hidden");
    if (hidden) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("窄屏侧栏收起");
}

async function patchJson(origin, pathname, body) {
  const response = await fetch(`${origin}${pathname}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return response.json();
}

async function shootStep8() {
  buildWeb();
  const server = await startLocalWorker();
  const browser = await launchBrowser();
  const qaDir = path.join(artifactsDir, "qa");
  const shotsDir = path.join(artifactsDir, "step8-shots");
  const legacyDir = process.env.WORKBENCH_STEP8_LEGACY_DIR || "";
  await mkdir(qaDir, { recursive: true });
  await mkdir(shotsDir, { recursive: true });
  const wide = { width: 1280, height: 800 };
  const narrow = { width: 560, height: 800 };
  const origin = server.origin;
  try {
    const scrollPage = await seedPage(origin, "宽表", null);
    const scrollDb = await postJson(origin, "/api/databases", { pageId: scrollPage.id, placement: "page" }, 201);
    for (const name of ["甲", "乙", "丙", "丁"]) {
      await postJson(origin, `/api/databases/${scrollDb.id}/properties`, { name, type: "text" }, 201);
    }
    await postJson(origin, `/api/databases/${scrollDb.id}/rows`, { title: "一行" }, 201);

    const todayPage = await seedPage(origin, "台北今天", null);
    const todayDb = await postJson(origin, "/api/databases", { pageId: todayPage.id, placement: "page" }, 201);
    await postJson(origin, `/api/databases/${todayDb.id}/rows`, { title: "今天这一行" }, 201);

    const source = await seedPage(origin, "来源两行", null);
    const target = await seedPage(origin, "目标两行", null);
    await putBlocks(origin, source.id, [
      {
        id: "two-line",
        parentBlockId: null,
        sortKey: "a0",
        type: "paragraph",
        props: {},
        content: [
          { type: "text", text: "第一行引用\n第二行引用\n第三行隐藏", styles: {} },
          { type: "pageMention", props: { pageId: target.id } },
        ],
        baseVersion: null,
      },
    ]);

    const history = await seedPage(origin, "旧标题历史", null);
    await patchJson(origin, `/api/pages/${history.id}`, { icon: "star" });
    const seeded = await putBlocks(origin, history.id, [
      {
        id: "hist-body",
        parentBlockId: null,
        sortKey: "a0",
        type: "paragraph",
        props: {},
        content: [{ type: "text", text: "旧句子历史", styles: {} }],
        baseVersion: null,
      },
    ]);
    await postJson(origin, `/api/pages/${history.id}/snapshots`, { source: "manual" });
    await patchJson(origin, `/api/pages/${history.id}`, { title: "新标题历史", icon: "note" });
    const live = seeded.blocks[0];
    await putBlocks(origin, history.id, [
      {
        id: live.id,
        parentBlockId: null,
        sortKey: live.sortKey,
        type: "paragraph",
        props: {},
        content: [{ type: "text", text: "新句子历史", styles: {} }],
        baseVersion: live.version,
      },
    ]);

    const templateSource = await seedPage(origin, "周报模板", null);
    await postJson(origin, `/api/pages/${templateSource.id}/template`, {}, 201);
    await postJson(origin, "/api/templates", { kind: "page", title: "", databaseId: null }, 201);

    const scrollContext = await browser.newContext({ viewport: narrow, colorScheme: "light", reducedMotion: "reduce" });
    const scroll = await scrollContext.newPage();
    await openLibrary(scroll, origin, scrollPage.id);
    await scroll.locator(".db-scroll").waitFor();
    await settleNarrow(scroll);
    await scroll.getByText("左右滑动查看其余列", { exact: true }).waitFor();
    await scroll.screenshot({ path: path.join(qaDir, "scroll-560.png") });
    await scroll.setViewportSize(wide);
    await waitForText(async () => (await scroll.getByText("左右滑动查看其余列", { exact: true }).count()) === 0, "1280 不提示");
    await scroll.screenshot({ path: path.join(qaDir, "scroll-1280.png") });
    await scroll.setViewportSize(narrow);
    await scroll.emulateMedia({ colorScheme: "dark" });
    await settleNarrow(scroll);
    await scroll.getByText("左右滑动查看其余列", { exact: true }).waitFor();
    await scroll.screenshot({ path: path.join(qaDir, "scroll-dark.png") });
    await scrollContext.close();

    const formulaContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    await formulaContext.addInitScript(() => {
      const fixed = Date.UTC(2026, 0, 15, 16, 30, 0);
      Date.now = () => fixed;
    });
    const formula = await formulaContext.newPage();
    await openLibrary(formula, origin, todayPage.id);
    await formula.getByRole("button", { name: "新列", exact: true }).click();
    const column = formula.getByRole("dialog", { name: "新列" });
    await column.getByLabel("列名").fill("今天");
    await chooseLabeled(formula, column.getByLabel("列类型"), "公式");
    await column.getByLabel("公式").fill("now()");
    await waitForText(async () => (await column.locator(".db-result").innerText()).trim() === "2026-01-16", "台北今天预览");
    const taipeiNote = column.getByText("今天按台北时间", { exact: true });
    await taipeiNote.waitFor();
    await taipeiNote.scrollIntoViewIfNeeded();
    await formula.screenshot({ path: path.join(qaDir, "formula-today-1280.png") });
    await formula.setViewportSize(narrow);
    await settleNarrow(formula);
    await taipeiNote.scrollIntoViewIfNeeded();
    await formula.screenshot({ path: path.join(qaDir, "formula-today-560.png") });
    await formula.setViewportSize(wide);
    await formula.emulateMedia({ colorScheme: "dark" });
    await taipeiNote.scrollIntoViewIfNeeded();
    await formula.screenshot({ path: path.join(qaDir, "formula-today-dark.png") });
    await formulaContext.close();

    const linkContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    const links = await linkContext.newPage();
    await openLibrary(links, origin, target.id);
    const backlinks = links.getByRole("region", { name: "反向链接" });
    await backlinks.getByRole("link", { name: "来源两行", exact: true }).waitFor();
    const snippet = (await backlinks.locator(".backlink-snippet").innerText()).replace(/\s+/g, "");
    if (!snippet.includes("第一行引用") || !snippet.includes("第二行引用") || snippet.includes("第三行隐藏")) {
      throw new Error(`引用片段 ${snippet}`);
    }
    await backlinks.scrollIntoViewIfNeeded();
    await links.screenshot({ path: path.join(qaDir, "backlinks-1280.png") });
    await links.emulateMedia({ colorScheme: "dark" });
    await links.screenshot({ path: path.join(qaDir, "backlinks-dark.png") });
    await links.emulateMedia({ colorScheme: "light" });
    await links.setViewportSize(narrow);
    await settleNarrow(links);
    await backlinks.scrollIntoViewIfNeeded();
    await links.screenshot({ path: path.join(qaDir, "backlinks-560.png") });
    await linkContext.close();

    const historyContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    const historyPage = await historyContext.newPage();
    await openLibrary(historyPage, origin, history.id);
    await historyPage.locator("main .bn-editor").waitFor();
    const title = historyPage.locator("main").getByRole("textbox", { name: "页面标题", exact: true });
    await title.focus();
    await historyPage.keyboard.press("Tab");
    await historyPage.keyboard.press("Enter");
    const dialog = historyPage.getByRole("dialog", { name: "历史" });
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "预览", exact: true }).click();
    await dialog.getByText("旧句子历史", { exact: true }).waitFor();
    await dialog.getByText("旧标题历史", { exact: true }).waitFor();
    await dialog.getByText("星标", { exact: true }).waitFor();
    await historyPage.screenshot({ path: path.join(qaDir, "snapshot-1280.png") });
    await historyPage.emulateMedia({ colorScheme: "dark" });
    await historyPage.screenshot({ path: path.join(qaDir, "snapshot-dark.png") });
    await historyPage.emulateMedia({ colorScheme: "light" });
    await historyPage.setViewportSize(narrow);
    await settleNarrow(historyPage);
    await dialog.getByRole("button", { name: "保存版本", exact: true }).scrollIntoViewIfNeeded();
    await historyPage.screenshot({ path: path.join(qaDir, "snapshot-560.png") });
    await historyPage.setViewportSize(wide);
    await dialog.getByRole("button", { name: "恢复这一版", exact: true }).click();
    const confirm = historyPage.getByRole("dialog", { name: "恢复这一版" });
    await confirm.waitFor();
    await confirm.getByText("旧标题历史", { exact: true }).waitFor();
    await confirm.getByText("星标", { exact: true }).waitFor();
    await historyPage.screenshot({ path: path.join(qaDir, "snapshot-restore-confirm-1280.png") });
    await historyContext.close();

    const templateContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    const templates = await templateContext.newPage();
    await templates.goto(`${origin}/#/library`, { waitUntil: "networkidle" });
    await templates.getByRole("heading", { level: 1, name: "资料", exact: true }).waitFor();
    await templates.getByRole("button", { name: "从模板新建", exact: true }).click();
    const menu = templates.getByRole("menu", { name: "从模板新建" });
    const caption = menu.locator(".menu-caption");
    await caption.waitFor();
    const captionStyle = await caption.evaluate((element) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--muted)";
      document.body.append(probe);
      const muted = getComputedStyle(probe).color;
      probe.remove();
      const style = getComputedStyle(element);
      return { size: style.fontSize, color: style.color, muted };
    });
    if (captionStyle.size !== "12px" || captionStyle.color !== captionStyle.muted || (await caption.innerText()) !== "从模板新建") {
      throw new Error(`模板小标题 ${JSON.stringify(captionStyle)}`);
    }
    await menu.getByRole("menuitem", { name: "周报模板", exact: true }).waitFor();
    await menu.getByRole("menuitem", { name: "无标题模板", exact: true }).waitFor();
    if ((await menu.getByRole("menuitem", { name: "无标题", exact: true }).count()) !== 0) {
      throw new Error("空标题模板仍显示无标题");
    }
    await templates.screenshot({ path: path.join(qaDir, "template-1280.png") });
    await templates.emulateMedia({ colorScheme: "dark" });
    await templates.screenshot({ path: path.join(qaDir, "template-dark.png") });
    await templates.emulateMedia({ colorScheme: "light" });
    await templates.setViewportSize(narrow);
    await settleNarrow(templates);
    await templates.screenshot({ path: path.join(qaDir, "template-560.png") });
    await templateContext.close();

    for (const name of ["scroll", "formula-today", "backlinks", "snapshot", "template"]) {
      await compareShot(browser, qaDir, name);
    }

    const legacy = [
      "backlinks-1280.png",
      "backlinks-560.png",
      "backlinks-dark.png",
      "snapshot-1280.png",
      "snapshot-560.png",
      "snapshot-dark.png",
      "snapshot-restore-confirm-1280.png",
      "template-1280.png",
      "template-560.png",
      "template-dark.png",
    ];
    if (legacyDir && existsSync(legacyDir)) {
      for (const name of legacy) {
        await copyFile(path.join(legacyDir, name), path.join(shotsDir, name));
      }
    }
    const generated = [
      ...["scroll", "formula-today", "backlinks", "snapshot", "template"].flatMap((name) => [
        `${name}-1280.png`,
        `${name}-dark.png`,
        `${name}-560.png`,
        `compare-${name}.png`,
      ]),
      "snapshot-restore-confirm-1280.png",
    ];
    for (const name of generated) {
      if (existsSync(path.join(qaDir, name))) {
        await copyFile(path.join(qaDir, name), path.join(shotsDir, name));
      }
    }
    const repoShots = path.join(artifactsDir, "step8-legacy-shots");
    await mkdir(repoShots, { recursive: true });
    for (const name of legacy) {
      const src = path.join(qaDir, name);
      if (existsSync(src)) await copyFile(src, path.join(repoShots, name));
    }
  } finally {
    await browser.close();
    await server.stop();
  }
}

async function shootStep9() {
  buildWeb();
  const server = await startLocalWorker();
  const browser = await launchBrowser();
  const qaDir = path.join(artifactsDir, "qa");
  const shotsDir = path.join(artifactsDir, "step9-shots");
  await mkdir(qaDir, { recursive: true });
  await mkdir(shotsDir, { recursive: true });
  const wide = { width: 1280, height: 800 };
  try {
    await seedPage(server.origin, "课堂笔记", null);
    const zipContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    const zipPage = await zipContext.newPage();
    await zipPage.goto(`${server.origin}/#/library`, { waitUntil: "networkidle" });
    await zipPage.getByRole("heading", { level: 1, name: "资料", exact: true }).waitFor();
    await zipPage.getByRole("button", { name: "导出工作区", exact: true }).waitFor();
    await zipPage.screenshot({ path: path.join(qaDir, "zip-1280.png") });
    await zipContext.close();

    const csvHost = await seedPage(server.origin, "往返表", null);
    const database = await postJson(server.origin, "/api/databases", { pageId: csvHost.id, placement: "page" }, 201);
    await postJson(server.origin, `/api/databases/${database.id}/rows`, { title: "旧行" }, 201);
    const csvContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    const csvPage = await csvContext.newPage();
    await csvPage.goto(`${server.origin}/#/library/${encodeURIComponent(csvHost.id)}`, { waitUntil: "networkidle" });
    await csvPage.getByRole("link", { name: "旧行", exact: true }).waitFor();
    await csvPage.getByRole("button", { name: "导入 CSV", exact: true }).waitFor();
    await csvPage.screenshot({ path: path.join(qaDir, "csv-1280.png") });
    await csvContext.close();

    const importContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    const importPage = await importContext.newPage();
    await importPage.goto(`${server.origin}/#/library`, { waitUntil: "networkidle" });
    await importPage.getByRole("button", { name: "导入 Markdown", exact: true }).click();
    const importDialog = importPage.getByRole("dialog", { name: "导入 Markdown" });
    await importDialog.waitFor();
    await importDialog.getByLabel("粘贴 Markdown").fill("# 导出页\n\n原来的句子\n");
    await importDialog.getByRole("button", { name: "导入", exact: true }).click();
    await importDialog.getByText("已建成新页面", { exact: true }).waitFor();
    await importDialog.getByText("原来的句子").waitFor();
    await importPage.screenshot({ path: path.join(qaDir, "import-md-1280.png") });
    await importContext.close();

    const template = await postJson(server.origin, "/api/templates", { kind: "page", title: "周报插入", databaseId: null }, 201);
    await putBlocks(server.origin, template.pageId, [
      {
        id: "menu-insert-sentence",
        parentBlockId: null,
        sortKey: "a0",
        type: "paragraph",
        props: {},
        content: [{ type: "text", text: "插进来的句子", styles: {} }],
        baseVersion: null,
      },
    ]);
    const target = await seedPage(server.origin, "被插入的页", null);
    await putBlocks(server.origin, target.id, [
      {
        id: "menu-insert-head",
        parentBlockId: null,
        sortKey: "a0",
        type: "paragraph",
        props: {},
        content: [{ type: "text", text: "页首原句", styles: {} }],
        baseVersion: null,
      },
    ]);
    const insertContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    const insertPage = await insertContext.newPage();
    await insertPage.goto(`${server.origin}/#/library/${encodeURIComponent(target.id)}`, { waitUntil: "networkidle" });
    await insertPage.getByText("页首原句", { exact: true }).waitFor();
    await insertPage.locator("main").getByRole("textbox", { name: "页面标题", exact: true }).focus();
    await insertPage.keyboard.press("Shift+Tab");
    await insertPage.keyboard.press("Enter");
    await insertPage.getByLabel("搜索操作").fill("插入");
    await insertPage.getByRole("menuitem", { name: "插入模板", exact: true }).click();
    const insertMenu = insertPage.getByRole("menu", { name: "插入模板" });
    await insertMenu.waitFor();
    await insertMenu.getByRole("menuitem", { name: "周报插入", exact: true }).click();
    await insertPage.getByText("已插入模板，加在页面末尾", { exact: true }).waitFor();
    await insertPage.getByText("插进来的句子", { exact: true }).waitFor();
    await insertPage.locator("main").getByRole("textbox", { name: "页面标题", exact: true }).focus();
    await insertPage.keyboard.press("Shift+Tab");
    await insertPage.keyboard.press("Enter");
    await insertPage.getByLabel("搜索操作").fill("插入");
    await insertPage.getByRole("menuitem", { name: "插入模板", exact: true }).click();
    await insertMenu.getByRole("menuitem", { name: "周报插入", exact: true }).waitFor();
    await insertPage.screenshot({ path: path.join(qaDir, "insert-template-1280.png") });
    await insertContext.close();

    const pdf = await uploadReady(server.origin, "青石.pdf", "application/pdf", onePagePdf());
    const posted = await fetch(`${server.origin}/api/files/${pdf.id}/text`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "青石记录",
    });
    if (!posted.ok) {
      throw new Error(await posted.text());
    }
    const pdfContext = await browser.newContext({ viewport: wide, colorScheme: "light", reducedMotion: "reduce" });
    const pdfPage = await pdfContext.newPage();
    await pdfPage.goto(`${server.origin}/#/library`, { waitUntil: "networkidle" });
    await pdfPage.keyboard.press("Control+k");
    const search = pdfPage.getByRole("dialog", { name: "搜索" });
    await search.waitFor();
    await search.getByLabel("搜索").fill("青石记录");
    await search.getByRole("option", { name: /青石记录/ }).waitFor();
    await pdfPage.screenshot({ path: path.join(qaDir, "pdf-search-1280.png") });
    await pdfContext.close();

    await compareShot(browser, qaDir, "history-more");
    await compareShot(browser, qaDir, "import-md");
    await compareShot(browser, qaDir, "csv");
    await compareShot(browser, qaDir, "insert-template");
    await compareShot(browser, qaDir, "zip");
    await compareShot(browser, qaDir, "pdf", "pdf-search");

    const names = [
      "csv-1280.png",
      "csv-560.png",
      "csv-dark.png",
      "export-md-1280.png",
      "history-more-1280.png",
      "history-more-560.png",
      "history-more-dark.png",
      "import-md-1280.png",
      "import-md-560.png",
      "import-md-dark.png",
      "insert-template-1280.png",
      "insert-template-560.png",
      "insert-template-dark.png",
      "pdf-failed-1280.png",
      "pdf-pending-1280.png",
      "pdf-scanned-1280.png",
      "pdf-search-1280.png",
      "pdf-search-560.png",
      "pdf-search-dark.png",
      "zip-1280.png",
      "zip-560.png",
      "zip-dark.png",
      "zip-too-big-1280.png",
      "compare-history-more.png",
      "compare-import-md.png",
      "compare-csv.png",
      "compare-insert-template.png",
      "compare-zip.png",
      "compare-pdf.png",
    ];
    const inputDir = process.env.WORKBENCH_SCREENSHOTS_INPUT_DIR || "";
    for (const name of names) {
      const localSrc = path.join(qaDir, name);
      const src = existsSync(localSrc) ? localSrc : (inputDir ? path.join(inputDir, name) : "");
      if (src && existsSync(src)) await copyFile(src, path.join(shotsDir, name));
    }
  } finally {
    await browser.close();
    await server.stop();
  }
}

if (process.argv.includes("--step9")) {
  await shootStep9();
  process.exit(0);
}

if (process.argv.includes("--step8")) {
  await shootStep8();
  process.exit(0);
}

if (process.argv.includes("--step7")) {
  await shootStep7();
  process.exit(0);
}

if (process.argv.includes("--tables")) {
  await shootTables();
  process.exit(0);
}

if (process.argv.includes("--views")) {
  await shootViews();
  process.exit(0);
}

const shots = [
  { name: "desktop", width: 1280, height: 800, colorScheme: "light", reducedMotion: "no-preference" },
  { name: "w560", width: 560, height: 800, colorScheme: "light", reducedMotion: "no-preference" },
  { name: "w540", width: 540, height: 800, colorScheme: "light", reducedMotion: "no-preference" },
  { name: "dark", width: 1280, height: 800, colorScheme: "dark", reducedMotion: "no-preference" },
  { name: "reduced", width: 1280, height: 800, colorScheme: "light", reducedMotion: "reduce" },
];

buildWeb();

const server = await startLocalWorker();
const browser = await launchBrowser();
await mkdir(outDir, { recursive: true });

try {
  for (const shot of shots) {
    const context = await browser.newContext({
      viewport: { width: shot.width, height: shot.height },
      colorScheme: shot.colorScheme,
      reducedMotion: shot.reducedMotion,
    });
    const page = await context.newPage();
    await page.goto(`${server.origin}/#/`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.querySelector("main [role=status]") === null);
    const links = await page.locator("nav a").evaluateAll((anchors) =>
      anchors.map((anchor) => {
        const href = anchor.getAttribute("href") || "";
        const id = href.replace(/^#\/?/, "") || "home";
        return { href, id };
      }),
    );
    await page.screenshot({ path: path.join(outDir, `home-${shot.name}.png`) });
    for (const link of links) {
      if (link.id === "home") {
        continue;
      }
      await page.goto(new URL(link.href, `${server.origin}/`).toString(), { waitUntil: "networkidle" });
      await page.waitForFunction(() => document.querySelector("main [role=status]") === null);
      await page.screenshot({ path: path.join(outDir, `${link.id}-${shot.name}.png`) });
    }
    await context.close();
  }

  const accentContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "light",
    reducedMotion: "no-preference",
  });
  const accentPage = await accentContext.newPage();
  await accentPage.goto(`${server.origin}/#/settings`, { waitUntil: "networkidle" });
  await accentPage.waitForFunction(() => document.querySelector("main [role=status]") === null);
  await accentPage.getByRole("radio", { name: "朱红", exact: true }).check();
  await accentPage.waitForFunction(
    () => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() === "#b42318",
  );
  await accentPage.screenshot({ path: path.join(outDir, "settings-accent.png") });
  await accentPage.goto(`${server.origin}/#/`, { waitUntil: "networkidle" });
  await accentPage.waitForFunction(() => document.querySelector("main [role=status]") === null);
  await accentPage.waitForFunction(
    () => getComputedStyle(document.documentElement).getPropertyValue("--accent-ink").trim() === "#b42318",
  );
  await accentPage.screenshot({ path: path.join(outDir, "home-accent.png") });
  await accentContext.close();

  const demoContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const demoPage = await demoContext.newPage();
  await demoPage.goto(`${server.origin}/?demo=1#/`, { waitUntil: "networkidle" });
  await demoPage.getByText("示例", { exact: true }).first().waitFor();
  await demoPage.screenshot({ path: path.join(outDir, "home-demo.png") });
  await demoContext.close();

  const ref = notionRefPath && existsSync(notionRefPath) ? await readFile(notionRefPath) : null;
  if (ref) {
    const home = await readFile(path.join(outDir, "home-demo.png"));
    const compare = await browser.newContext({ viewport: { width: 2400, height: 900 }, colorScheme: "light" });
    const comparePage = await compare.newPage();
    await comparePage.setContent(`<!doctype html>
    <meta charset="utf-8">
    <style>
      html, body { margin: 0; background: #fff; }
      .row { display: flex; align-items: flex-start; gap: 12px; width: max-content; background: #fff; }
      img { height: 800px; width: auto; display: block; }
    </style>
    <div class="row">
      <img alt="" src="data:image/png;base64,${ref.toString("base64")}">
      <img alt="" src="data:image/png;base64,${home.toString("base64")}">
    </div>`);
    await comparePage.locator(".row").screenshot({ path: path.join(outDir, "compare-ref.png") });
    await compare.close();
  }

  const cleared = await fetch(`${server.origin}/api/preferences`, { method: "DELETE" });
  if (!cleared.ok) {
    throw new Error(await cleared.text());
  }

  const course = await seedPage(server.origin, "课程安排", null);
  const favorite = await fetch(`${server.origin}/api/pages/${course.id}/favorite`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  if (!favorite.ok) {
    throw new Error(await favorite.text());
  }
  const reading = await seedPage(server.origin, "阅读清单", course.id);
  const chapter = await seedPage(server.origin, "第一章", reading.id);
  const draft = await seedPage(server.origin, "旧草稿", null);
  const trashed = await fetch(`${server.origin}/api/pages/${draft.id}`, { method: "DELETE" });
  if (!trashed.ok) {
    throw new Error(await trashed.text());
  }

  const libraryContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const libraryPage = await libraryContext.newPage();
  await libraryPage.goto(`${server.origin}/#/library`, { waitUntil: "networkidle" });
  await libraryPage.waitForFunction(() => document.querySelector("main [role=status]") === null);
  const courseRow = libraryPage.getByRole("treeitem", { name: "课程安排", exact: true });
  await courseRow.waitFor();
  await courseRow.hover();
  await libraryPage.locator("nav").screenshot({ path: path.join(outDir, "materials-tree-1280.png") });
  await libraryPage.getByRole("button", { name: "展开课程安排", exact: true }).click();
  await libraryPage.getByRole("button", { name: "展开阅读清单", exact: true }).click();
  await libraryPage.locator("main").getByRole("link", { name: "第一章", exact: true }).waitFor();
  await libraryPage.mouse.move(0, 0);
  await libraryPage.screenshot({ path: path.join(outDir, "materials-list-1280.png") });
  await libraryPage.screenshot({ path: path.join(outDir, "polish-1280.png") });
  await libraryPage.goto(`${server.origin}/#/library/${encodeURIComponent(chapter.id)}`, { waitUntil: "networkidle" });
  await libraryPage.locator(".bn-editor").waitFor();
  await libraryPage.screenshot({ path: path.join(outDir, "materials-page-1280.png") });
  await libraryPage.goto(`${server.origin}/#/trash`, { waitUntil: "networkidle" });
  await libraryPage.waitForFunction(() => document.querySelector("main [role=status]") === null);
  await libraryPage.getByRole("button", { name: "恢复", exact: true }).waitFor();
  await libraryPage.screenshot({ path: path.join(outDir, "materials-trash-1280.png") });
  await libraryContext.close();

  const darkContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  const darkPage = await darkContext.newPage();
  await darkPage.goto(`${server.origin}/#/library`, { waitUntil: "networkidle" });
  await darkPage.waitForFunction(() => document.querySelector("main [role=status]") === null);
  await darkPage.getByRole("treeitem", { name: "课程安排", exact: true }).waitFor();
  await darkPage.screenshot({ path: path.join(outDir, "materials-dark.png") });
  await darkContext.close();

  const narrowContext = await browser.newContext({
    viewport: { width: 560, height: 800 },
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const narrowPage = await narrowContext.newPage();
  await narrowPage.goto(`${server.origin}/#/library`, { waitUntil: "networkidle" });
  await narrowPage.waitForFunction(() => document.querySelector("main [role=status]") === null);
  await narrowPage.locator("main").getByRole("link", { name: "课程安排", exact: true }).waitFor();
  await narrowPage.screenshot({ path: path.join(outDir, "materials-560.png") });
  await narrowPage.screenshot({ path: path.join(outDir, "polish-560-collapsed.png") });
  await narrowPage.getByRole("button", { name: "打开侧栏", exact: true }).click();
  await narrowPage.getByRole("treeitem", { name: "第一章", exact: true }).waitFor();
  await narrowPage.screenshot({ path: path.join(outDir, "polish-560-open.png") });
  await narrowContext.close();

  if (ref) {
    const listShot = await readFile(path.join(outDir, "materials-list-1280.png"));
    const libraryCompare = await browser.newContext({ viewport: { width: 2400, height: 900 }, colorScheme: "light" });
    const libraryComparePage = await libraryCompare.newPage();
    await libraryComparePage.setContent(`<!doctype html>
    <meta charset="utf-8">
    <style>
      html, body { margin: 0; background: #fff; }
      .row { display: flex; align-items: flex-start; gap: 12px; width: max-content; background: #fff; }
      img { height: 800px; width: auto; display: block; }
    </style>
    <div class="row">
      <img alt="" src="data:image/png;base64,${ref.toString("base64")}">
      <img alt="" src="data:image/png;base64,${listShot.toString("base64")}">
    </div>`);
    await libraryComparePage.locator(".row").screenshot({ path: path.join(outDir, "compare-library.png") });
    await libraryCompare.close();
  }

  const note = await seedPage(server.origin, "极限", null);
  let slashNote = null;
  const formulaBlock = (id) => ({
    id,
    parentBlockId: null,
    sortKey: "a0",
    type: "paragraph",
    props: {},
    content: [
      { type: "text", text: "当 x 趋近于 0 时，", styles: {} },
      { type: "mathInline", props: { formula: "\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1" } },
      { type: "text", text: "。这行公式和文字在同一行。", styles: {} },
    ],
    baseVersion: null,
  });
  await putBlocks(server.origin, note.id, [formulaBlock("shotpara")]);

  function formulaOnTextLine() {
    const formula = document.querySelector(".bn-editor .katex");
    const host = formula && formula.closest(".bn-inline-content");
    if (!formula || !host) {
      return { onLine: false, reason: "missing" };
    }
    const box = formula.getBoundingClientRect();
    const center = box.top + box.height / 2;
    const lines = [];
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.textContent || !node.textContent.trim()) {
        continue;
      }
      if (node.parentElement && node.parentElement.closest(".katex, .math-inline, .math-inline-source, .math-error")) {
        continue;
      }
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (rect.width > 0 && rect.height > 0 && rect.height < 96) {
          lines.push({ top: rect.top, bottom: rect.bottom, height: rect.height });
        }
      }
    }
    return {
      onLine: lines.some((rect) => center >= rect.top - 1 && center <= rect.bottom + 1),
      center,
      lines,
    };
  }

  function editorFocusRing() {
    const editor = document.querySelector(".bn-editor");
    if (!editor) {
      return [{ className: "missing" }];
    }
    const already = document.activeElement === editor;
    editor.focus();
    const offenders = [];
    let node = editor;
    while (node && node !== document.body) {
      const style = getComputedStyle(node);
      const width = Number.parseFloat(style.outlineWidth) || 0;
      if (style.outlineStyle !== "none" && width >= 1) {
        offenders.push({ className: String(node.className), width, style: style.outlineStyle });
      }
      node = node.parentElement;
    }
    if (!already && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    return offenders;
  }

  async function openEditor(page, viewport) {
    await page.goto(`${server.origin}/#/library/${encodeURIComponent(note.id)}`, { waitUntil: "networkidle" });
    await page.locator(".bn-editor").waitFor();
    await page.getByLabel("页面标题").waitFor();
    await page.getByText("当 x 趋近于 0 时", { exact: false }).waitFor();
    await page.locator(".katex").first().waitFor();
    const bodyText = await page.locator("body").innerText();
    if (bodyText.includes("正文编辑稍后上线")) {
      throw new Error("placeholder still shown");
    }
    const title = await page.getByLabel("页面标题").inputValue();
    if (title !== "极限") {
      throw new Error(`title is ${title}`);
    }
    const aligned = await page.evaluate(formulaOnTextLine);
    if (!aligned.onLine) {
      throw new Error(`inline formula is not on the text line ${JSON.stringify(aligned)}`);
    }
    const ring = await page.evaluate(editorFocusRing);
    if (ring.length > 0) {
      throw new Error(`editor focus ring ${JSON.stringify(ring)}`);
    }
    assertInside(await page.locator(".bn-editor").boundingBox(), viewport, "editor");
  }

  async function openSlash(page) {
    await page.goto(`${server.origin}/#/library`, { waitUntil: "networkidle" });
    await page.reload({ waitUntil: "networkidle" });
    await page.goto(`${server.origin}/#/library/${encodeURIComponent(slashNote.id)}`, { waitUntil: "networkidle" });
    await page.locator(".bn-editor").waitFor();
    await page.getByText("当 x 趋近于 0 时", { exact: false }).waitFor();
    const editor = page.locator(".bn-editor");
    const box = await editor.boundingBox();
    await page.mouse.click(box.x + 80, box.y + box.height - 12);
    await page.keyboard.type("/");
    await page.getByText("段落", { exact: true }).waitFor();
    const menu = page.locator(".bn-suggestion-menu");
    await menu.waitFor();
    await page.waitForFunction(() => {
      const open = document.querySelector(".bn-suggestion-menu");
      if (!open) {
        return false;
      }
      let node = open;
      while (node) {
        if (Number.parseFloat(getComputedStyle(node).opacity) < 0.99) {
          return false;
        }
        node = node.parentElement;
      }
      const title = open.querySelector(".bn-ak-suggestion-menu-item-title");
      return title !== null && getComputedStyle(title).color === "rgb(31, 31, 31)";
    });
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
    return menu;
  }

  async function closeSlash(page) {
    await page.keyboard.press("Escape");
    await page.locator(".bn-suggestion-menu").waitFor({ state: "hidden" });
    if ((await page.locator(".bn-editor").innerText()).includes("/")) {
      await page.keyboard.press("Control+z");
    }
    await page.waitForFunction(() => !(document.querySelector(".bn-editor")?.innerText || "").includes("/"));
    await page.waitForTimeout(1000);
    const response = await fetch(`${server.origin}/api/pages/${slashNote.id}/blocks`);
    const dumped = await response.text();
    if (!response.ok || dumped.includes('"text":"/"')) {
      throw new Error(`slash character stayed on the slash page ${dumped.slice(0, 400)}`);
    }
  }

  const editorContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const editorPage = await editorContext.newPage();
  await openEditor(editorPage, { width: 1280, height: 800 });
  await editorPage.screenshot({ path: path.join(outDir, "materials-editor-1280.png") });

  const editorDark = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  const editorDarkPage = await editorDark.newPage();
  await openEditor(editorDarkPage, { width: 1280, height: 800 });
  const darkColors = await editorDarkPage.evaluate(() => {
    const editor = document.querySelector(".bn-editor");
    const side = document.querySelector(".side");
    const editorStyle = getComputedStyle(editor);
    const sideStyle = getComputedStyle(side);
    return {
      editorColor: editorStyle.color,
      editorBackground: editorStyle.backgroundColor,
      pageBackground: getComputedStyle(document.body).backgroundColor,
      sideBackground: sideStyle.backgroundColor,
      formulaColor: getComputedStyle(document.querySelector(".katex")).color,
    };
  });
  const expectDark = {
    editorColor: "rgb(255, 255, 255)",
    editorBackground: "rgb(14, 19, 26)",
    pageBackground: "rgb(14, 19, 26)",
    sideBackground: "rgb(23, 28, 36)",
    formulaColor: "rgb(255, 255, 255)",
  };
  for (const [key, value] of Object.entries(expectDark)) {
    if (darkColors[key] !== value) {
      throw new Error(`${key} is ${darkColors[key]}, expected ${value}`);
    }
  }
  await editorDarkPage.screenshot({ path: path.join(outDir, "materials-editor-dark.png") });
  await editorDark.close();

  const editorNarrow = await browser.newContext({
    viewport: { width: 560, height: 800 },
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const editorNarrowPage = await editorNarrow.newPage();
  const narrowViewport = { width: 560, height: 800 };
  await openEditor(editorNarrowPage, narrowViewport);
  await editorNarrowPage.getByRole("button", { name: "打开侧栏", exact: true }).waitFor();
  const closedSide = await editorNarrowPage.locator(".side").evaluate((element) => {
    const style = getComputedStyle(element);
    return { position: style.position, visibility: style.visibility };
  });
  if (closedSide.position !== "fixed" || closedSide.visibility !== "hidden") {
    throw new Error(`closed sidebar ${JSON.stringify(closedSide)}`);
  }
  await editorNarrowPage.getByRole("button", { name: "打开侧栏", exact: true }).click();
  await editorNarrowPage.locator(".side.is-open").waitFor();
  const openSide = await editorNarrowPage.locator(".side.is-open").evaluate((element) => {
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    return { position: style.position, width: box.width };
  });
  if (openSide.position !== "fixed" || openSide.width < 540) {
    throw new Error(`sidebar overlay ${JSON.stringify(openSide)}`);
  }
  await editorNarrowPage.keyboard.press("Escape");
  await editorNarrowPage.locator(".side.is-open").waitFor({ state: "hidden" });
  const bodyLine = editorNarrowPage.getByText("当 x 趋近于 0 时", { exact: false });
  await bodyLine.hover();
  const handle = editorNarrowPage.getByRole("button", { name: "打开菜单" });
  await handle.waitFor();
  const handleBox = assertInside(await handle.boundingBox(), narrowViewport, "handle");
  if (handleBox.width < 44 || handleBox.height < 44) {
    throw new Error(`handle box ${JSON.stringify(handleBox)}`);
  }
  await handle.click();
  await editorNarrowPage.getByRole("menuitem", { name: "拷贝链接", exact: true }).waitFor();
  await editorNarrowPage.keyboard.press("Escape");
  await editorNarrowPage.mouse.move(8, 8);
  assertInside(await editorNarrowPage.locator(".bn-editor").boundingBox(), narrowViewport, "narrow editor");
  const narrowText = await editorNarrowPage.locator(".bn-editor").innerText();
  if (narrowText.includes("/")) {
    throw new Error("narrow editor already contains a slash");
  }
  if (await editorNarrowPage.locator(".bn-suggestion-menu").count()) {
    throw new Error("narrow editor screenshot still has the slash menu");
  }
  const narrowSide = await editorNarrowPage.locator(".side").evaluate((element) => getComputedStyle(element).visibility);
  if (narrowSide !== "hidden") {
    throw new Error(`sidebar visible in 560 editor shot: ${narrowSide}`);
  }
  await editorNarrowPage.screenshot({ path: path.join(outDir, "materials-editor-560.png") });
  slashNote = await seedPage(server.origin, "斜杠", null);
  await putBlocks(server.origin, slashNote.id, [formulaBlock("slashpara")]);
  const narrowMenu = await openSlash(editorNarrowPage);
  assertInside(await narrowMenu.boundingBox(), narrowViewport, "narrow slash menu");
  assertInside(await editorNarrowPage.locator(".bn-editor").boundingBox(), narrowViewport, "narrow editor with menu");
  await editorNarrowPage.screenshot({ path: path.join(outDir, "materials-slash-560.png") });
  await closeSlash(editorNarrowPage);
  await editorNarrow.close();

  const slashMenu = await openSlash(editorPage);
  const menuStyle = await slashMenu.evaluate((element) => {
    const style = getComputedStyle(element);
    const selected = element.querySelector("[aria-selected='true']");
    const selectedStyle = selected ? getComputedStyle(selected) : null;
    const small = [];
    for (const node of element.querySelectorAll("*")) {
      if (node.childNodes.length === 1 && node.childNodes[0].nodeType === Node.TEXT_NODE) {
        const text = node.textContent.trim();
        const size = parseFloat(getComputedStyle(node).fontSize);
        if (text && size < 12) {
          small.push({ text, size });
        }
      }
    }
    return {
      background: style.backgroundColor,
      shadow: style.boxShadow,
      selected: selectedStyle ? selectedStyle.backgroundColor : "",
      small,
    };
  });
  if (menuStyle.background !== "rgb(255, 255, 255)") {
    throw new Error(`slash menu background ${menuStyle.background}`);
  }
  if (!menuStyle.shadow.includes("rgba(31, 31, 31, 0.05)")) {
    throw new Error(`slash menu shadow ${menuStyle.shadow}`);
  }
  if (menuStyle.selected !== "rgb(239, 239, 237)") {
    throw new Error(`slash selection ${menuStyle.selected}`);
  }
  if (menuStyle.small.length > 0) {
    throw new Error(`slash text under 12px ${JSON.stringify(menuStyle.small)}`);
  }
  assertInside(await slashMenu.boundingBox(), { width: 1280, height: 800 }, "slash menu");
  const slashRing = await editorPage.evaluate(() => {
    const editor = document.querySelector(".bn-editor");
    const offenders = [];
    let node = editor;
    while (node && node !== document.body) {
      const style = getComputedStyle(node);
      const width = Number.parseFloat(style.outlineWidth) || 0;
      if (style.outlineStyle !== "none" && width >= 1) {
        offenders.push({ className: String(node.className), width });
      }
      node = node.parentElement;
    }
    return offenders;
  });
  if (slashRing.length > 0) {
    throw new Error(`slash editor focus ring ${JSON.stringify(slashRing)}`);
  }
  await editorPage.screenshot({ path: path.join(outDir, "materials-slash-1280.png") });
  await closeSlash(editorPage);
  await editorContext.close();

  if (ref) {
    const editorShot = await readFile(path.join(outDir, "materials-editor-1280.png"));
    const editorCompare = await browser.newContext({ viewport: { width: 2400, height: 900 }, colorScheme: "light" });
    const editorComparePage = await editorCompare.newPage();
    await editorComparePage.setContent(`<!doctype html>
    <meta charset="utf-8">
    <style>
      html, body { margin: 0; background: #fff; }
      .row { display: flex; align-items: flex-start; gap: 12px; width: max-content; background: #fff; }
      img { height: 800px; width: auto; display: block; }
    </style>
    <div class="row">
      <img alt="" src="data:image/png;base64,${ref.toString("base64")}">
      <img alt="" src="data:image/png;base64,${editorShot.toString("base64")}">
    </div>`);
    await editorComparePage.locator(".row").screenshot({ path: path.join(outDir, "compare-editor.png") });
    await editorCompare.close();
  }

  const pdfBytes = onePagePdf();
  await uploadReady(server.origin, "课堂笔记.png", "image/png", TINY_PNG);
  await uploadReady(server.origin, "特征值.txt", "text/plain", Buffer.from("笔记特征值\n"));

  const filesContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const filesPage = await filesContext.newPage();
  await filesPage.goto(`${server.origin}/#/files`, { waitUntil: "networkidle" });
  await filesPage.getByRole("heading", { level: 1, name: "资料库", exact: true }).waitFor();
  await filesPage.waitForFunction(() => document.querySelector("main [role=status]") === null);
  await filesPage.getByRole("cell", { name: /课堂笔记\.png/ }).waitFor();
  if ((await filesPage.locator("main .primary").count()) !== 1) {
    throw new Error("files view does not have exactly one primary button");
  }
  const uploadLabel = (await filesPage.locator("main .primary").innerText()).trim();
  if (uploadLabel !== "上传") {
    throw new Error(`primary button is ${uploadLabel}`);
  }
  await filesPage.screenshot({ path: path.join(outDir, "files-1280.png") });
  await filesContext.close();

  const progressContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const progressPage = await progressContext.newPage();
  await progressPage.goto(`${server.origin}/#/files`, { waitUntil: "networkidle" });
  await progressPage.getByRole("heading", { level: 1, name: "资料库", exact: true }).waitFor();
  await progressPage.waitForFunction(() => document.querySelector("main [role=status]") === null);
  const cdp = await progressContext.newCDPSession(progressPage);
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: 32 * 1024,
  });
  const slowPng = Buffer.concat([TINY_PNG, Buffer.alloc(256 * 1024, 7)]);
  const progressBar = progressPage.getByRole("progressbar");
  await progressPage.locator("main input[type=file]").setInputFiles({
    name: "进度.png",
    mimeType: "image/png",
    buffer: slowPng,
  });
  await progressBar.waitFor();
  let progressSeen = "missing";
  const progressDeadline = Date.now() + 20000;
  while (Date.now() < progressDeadline) {
    progressSeen = await progressPage.evaluate(() => {
      const node = document.querySelector("[role=progressbar]");
      if (!node) {
        return "missing";
      }
      const fill = node.querySelector("span");
      const transform = fill ? getComputedStyle(fill).transform : "";
      const box = node.getBoundingClientRect();
      return `${node.getAttribute("aria-valuenow")} ${transform} ${box.width}x${box.height}`;
    });
    const value = Number(progressSeen.split(" ")[0]);
    if (value >= 8 && value <= 92) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  const progressValue = Number(progressSeen.split(" ")[0]);
  if (!(progressValue >= 8 && progressValue <= 92)) {
    throw new Error(`upload progress did not stay mid-bar: ${progressSeen}`);
  }
  const progressBox = await progressBar.boundingBox();
  if (!progressBox || progressBox.height < 2 || progressBox.width < 40) {
    throw new Error(`progress bar box ${JSON.stringify(progressBox)}`);
  }
  await progressPage.screenshot({ path: path.join(outDir, "files-upload-progress.png") });
  await writeFile(path.join(artifactsDir, "step4-progress.txt"), progressSeen);
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  await progressPage.getByRole("cell", { name: /进度\.png/ }).waitFor();
  await progressContext.close();

  const mixed = await seedPage(server.origin, "图和文件", null);
  const mixedContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const mixedPage = await mixedContext.newPage();
  await mixedPage.goto(`${server.origin}/#/library/${encodeURIComponent(mixed.id)}`, { waitUntil: "networkidle" });
  await mixedPage.locator(".bn-editor").waitFor();
  await dropFiles(mixedPage, ".page-editor", [
    { name: "课堂图.png", type: "image/png", bytes: TINY_PNG },
    { name: "第一页.pdf", type: "application/pdf", bytes: pdfBytes },
    {
      name: "讲义.docx",
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      bytes: OFFICE_ZIP,
    },
  ]);
  await waitForText(async () => {
    const response = await fetch(`${server.origin}/api/pages/${mixed.id}/blocks`);
    const dumped = await response.text();
    return response.ok && dumped.includes("课堂图.png") && dumped.includes("第一页.pdf") && dumped.includes("讲义.docx");
  }, "editor file blocks saved");
  await mixedPage.reload({ waitUntil: "networkidle" });
  const shotImage = mixedPage.locator(".file-block img");
  await shotImage.waitFor();
  if ((await shotImage.getAttribute("alt")) !== "课堂图.png") {
    throw new Error("editor image alt");
  }
  if (!(await shotImage.evaluate((node) => node.complete && node.naturalWidth > 0))) {
    throw new Error("editor image has no pixels");
  }
  await waitForText(async () => mixedPage.locator(".pdf-view canvas").evaluate((canvas) => {
    if (!(canvas instanceof HTMLCanvasElement) || canvas.width < 8 || canvas.height < 8) {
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
  }), "pdf first page ink");
  await mixedPage.getByText("讲义.docx", { exact: true }).waitFor();
  await mixedPage.getByRole("link", { name: "下载", exact: true }).waitFor();
  if ((await mixedPage.locator("iframe").count()) !== 0) {
    throw new Error("office block rendered an iframe");
  }
  if ((await mixedPage.locator("canvas").count()) !== 1) {
    throw new Error("office block rendered an extra canvas");
  }
  const canvasBox = await mixedPage.locator(".pdf-view canvas").evaluate((canvas) => {
    const style = getComputedStyle(canvas);
    return { margin: style.margin, width: style.width, height: style.height };
  });
  await writeFile(path.join(artifactsDir, "step4-pdf-canvas.txt"), JSON.stringify(canvasBox));
  await mixedPage.screenshot({ path: path.join(outDir, "editor-files-1280.png") });
  await mixedContext.close();

  const found = await seedPage(server.origin, "特征值笔记", null);
  await putBlocks(server.origin, found.id, [
    {
      id: "searchpara",
      parentBlockId: null,
      sortKey: "a0",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: "正文里的特征值。", styles: {} }],
      baseVersion: null,
    },
  ]);
  const searchContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const searchPage = await searchContext.newPage();
  await searchPage.goto(`${server.origin}/#/library/${encodeURIComponent(found.id)}`, { waitUntil: "networkidle" });
  await searchPage.locator(".bn-editor").waitFor();
  await searchPage.getByText("正文里的特征值", { exact: false }).waitFor();
  await searchPage.keyboard.press("Control+k");
  const searchDialog = searchPage.getByRole("dialog", { name: "搜索" });
  await searchDialog.waitFor();
  await searchDialog.getByLabel("搜索").fill("特征值");
  await searchDialog.getByRole("option", { name: /特征值笔记/ }).first().waitFor();
  await searchDialog.getByRole("option", { name: /特征值\.txt/ }).waitFor();
  await searchDialog.getByText("正文里的特征值").first().waitFor();
  const searchPaint = await searchDialog.evaluate((element) => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, shadow: style.boxShadow, color: style.color };
  });
  if (searchPaint.background !== "rgb(255, 255, 255)") {
    throw new Error(`search background ${searchPaint.background}`);
  }
  if (!searchPaint.shadow.includes("rgba(31, 31, 31, 0.05)")) {
    throw new Error(`search shadow ${searchPaint.shadow}`);
  }
  await writeFile(path.join(artifactsDir, "step4-search-paint.txt"), JSON.stringify(searchPaint));
  await searchPage.screenshot({ path: path.join(outDir, "search-palette-1280.png") });
  await searchContext.close();

  const filesDark = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  const filesDarkPage = await filesDark.newPage();
  await filesDarkPage.goto(`${server.origin}/#/files`, { waitUntil: "networkidle" });
  await filesDarkPage.getByRole("heading", { level: 1, name: "资料库", exact: true }).waitFor();
  await filesDarkPage.getByRole("cell", { name: /课堂笔记\.png/ }).waitFor();
  const darkPaint = await filesDarkPage.evaluate(() => {
    const side = document.querySelector(".side");
    const title = document.querySelector("h1");
    return {
      page: getComputedStyle(document.body).backgroundColor,
      side: side ? getComputedStyle(side).backgroundColor : "",
      title: title ? getComputedStyle(title).color : "",
    };
  });
  if (darkPaint.page !== "rgb(14, 19, 26)" || darkPaint.side !== "rgb(23, 28, 36)" || darkPaint.title !== "rgb(255, 255, 255)") {
    throw new Error(`files dark paint ${JSON.stringify(darkPaint)}`);
  }
  await writeFile(path.join(artifactsDir, "step4-files-dark.txt"), JSON.stringify(darkPaint));
  await filesDarkPage.screenshot({ path: path.join(outDir, "files-dark.png") });
  await filesDark.close();

  const filesNarrow = await browser.newContext({
    viewport: { width: 560, height: 800 },
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const filesNarrowPage = await filesNarrow.newPage();
  const filesViewport = { width: 560, height: 800 };
  await filesNarrowPage.goto(`${server.origin}/#/files`, { waitUntil: "networkidle" });
  await filesNarrowPage.getByRole("heading", { level: 1, name: "资料库", exact: true }).waitFor();
  await filesNarrowPage.getByRole("cell", { name: /课堂笔记\.png/ }).waitFor();
  const filesClosed = await filesNarrowPage.locator(".side").evaluate((element) => {
    const style = getComputedStyle(element);
    return { position: style.position, visibility: style.visibility };
  });
  if (filesClosed.position !== "fixed" || filesClosed.visibility !== "hidden") {
    throw new Error(`files sidebar ${JSON.stringify(filesClosed)}`);
  }
  const narrowUpload = filesNarrowPage.locator("main .primary");
  const narrowUploadBox = assertInside(await narrowUpload.boundingBox(), filesViewport, "files upload");
  if (narrowUploadBox.height < 44) {
    throw new Error(`files upload target ${JSON.stringify(narrowUploadBox)}`);
  }
  assertInside(await filesNarrowPage.locator("main table").boundingBox(), filesViewport, "files table");
  const uploadHit = await filesNarrowPage.evaluate((point) => {
    const node = document.elementFromPoint(point.x, point.y);
    return node && "closest" in node ? node.closest("button")?.textContent?.trim() ?? "" : "";
  }, { x: narrowUploadBox.x + narrowUploadBox.width / 2, y: narrowUploadBox.y + narrowUploadBox.height / 2 });
  if (uploadHit !== "上传") {
    throw new Error(`upload hit target is ${uploadHit}`);
  }
  await filesNarrowPage.screenshot({ path: path.join(outDir, "files-560.png") });
  await filesNarrow.close();

  if (ref) {
    const filesShot = await readFile(path.join(outDir, "files-1280.png"));
    const filesCompare = await browser.newContext({ viewport: { width: 2400, height: 900 }, colorScheme: "light" });
    const filesComparePage = await filesCompare.newPage();
    await filesComparePage.setContent(`<!doctype html>
    <meta charset="utf-8">
    <style>
      html, body { margin: 0; background: #fff; }
      .row { display: flex; align-items: flex-start; gap: 12px; width: max-content; background: #fff; }
      img { height: 800px; width: auto; display: block; }
    </style>
    <div class="row">
      <img alt="" src="data:image/png;base64,${ref.toString("base64")}">
      <img alt="" src="data:image/png;base64,${filesShot.toString("base64")}">
    </div>`);
    await filesComparePage.locator(".row").screenshot({ path: path.join(outDir, "compare-files.png") });
    await filesCompare.close();
  }

  const stepShots = path.join(artifactsDir, "step4-shots");
  await mkdir(stepShots, { recursive: true });
  for (const name of [
    "files-1280.png",
    "files-upload-progress.png",
    "editor-files-1280.png",
    "search-palette-1280.png",
    "files-dark.png",
    "files-560.png",
    "compare-files.png",
  ]) {
    if (existsSync(path.join(outDir, name))) {
      await copyFile(path.join(outDir, name), path.join(stepShots, name));
    }
  }
} finally {
  await browser.close();
  await server.stop();
}
