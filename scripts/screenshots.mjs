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
  await libraryPage.getByText("正文编辑稍后上线", { exact: true }).waitFor();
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
} finally {
  await browser.close();
  await server.stop();
}
