import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./browser.mjs";
import { startLocalWorker } from "./local-worker.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "qa", "shots");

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

const shots = [
  { name: "desktop", width: 1280, height: 800, colorScheme: "light", reducedMotion: "no-preference" },
  { name: "w560", width: 560, height: 800, colorScheme: "light", reducedMotion: "no-preference" },
  { name: "w540", width: 540, height: 800, colorScheme: "light", reducedMotion: "no-preference" },
  { name: "dark", width: 1280, height: 800, colorScheme: "dark", reducedMotion: "no-preference" },
  { name: "reduced", width: 1280, height: 800, colorScheme: "light", reducedMotion: "reduce" },
];

execFileSync("npm", ["run", "build", "-w", "@workbench/web"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, CI: "1" },
});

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

  const ref = await readFile("/workspace/workbench-plan/ref/notion-ref.png");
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
  await editorNarrowPage.getByText("上移", { exact: true }).waitFor();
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
} finally {
  await browser.close();
  await server.stop();
}
