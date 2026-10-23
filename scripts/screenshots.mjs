import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./browser.mjs";
import { startLocalWorker } from "./local-worker.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "qa", "shots");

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
} finally {
  await browser.close();
  await server.stop();
}
