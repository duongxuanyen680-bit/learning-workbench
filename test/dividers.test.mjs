import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";

let server;
let browser;

const HAIRLINE = {
  light: "230,229,225",
  dark: "50,58,70",
};
const SIDE = {
  light: "247,247,245",
  dark: "23,28,36",
};

function channels(color) {
  return color.split(",").map(Number);
}

function blendOf(color, scheme) {
  const rgb = channels(color);
  const line = channels(HAIRLINE[scheme]);
  const side = channels(SIDE[scheme]);
  return rgb.every((channel, index) => {
    const lo = Math.min(line[index], side[index]);
    const hi = Math.max(line[index], side[index]);
    return channel > lo && channel < hi;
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

async function dividerFacts(page) {
  const shot = await page.screenshot();
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(img, 0, 0);
    const dpr = window.devicePixelRatio;
    const rules = [...document.querySelectorAll("[data-rule]")].map((el) => {
      const rect = el.getBoundingClientRect();
      const x0 = Math.floor(rect.left * dpr);
      const x1 = Math.ceil(rect.right * dpr);
      const y0 = Math.floor(rect.top * dpr);
      const y1 = Math.ceil(rect.bottom * dpr);
      const data = context.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      const colors = new Set();
      for (let index = 0; index < data.length; index += 4) {
        colors.add(`${data[index]},${data[index + 1]},${data[index + 2]}`);
      }
      const spanX = x1 - x0;
      const spanY = y1 - y0;
      return {
        name: el.getAttribute("data-rule"),
        colors: [...colors].sort(),
        thin: Math.min(spanX, spanY),
      };
    });
    const links = [...document.querySelectorAll("nav a")];
    const gaps = [];
    for (let index = 0; index < links.length - 1; index += 1) {
      if (links[index].nextElementSibling !== links[index + 1]) {
        continue;
      }
      const above = links[index].getBoundingClientRect();
      const below = links[index + 1].getBoundingClientRect();
      if (below.top - above.bottom < 1) {
        continue;
      }
      const x0 = Math.floor((above.left + 8) * dpr);
      const x1 = Math.ceil((above.right - 8) * dpr);
      const y0 = Math.floor(above.bottom * dpr);
      const y1 = Math.ceil(below.top * dpr);
      const data = context.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      const colors = new Set();
      for (let pixel = 0; pixel < data.length; pixel += 4) {
        colors.add(`${data[pixel]},${data[pixel + 1]},${data[pixel + 2]}`);
      }
      gaps.push([...colors].sort());
    }
    return { rules, gaps };
  }, shot.toString("base64"));
}

test("侧栏和顶栏分隔线在各主题里是同一条发丝线", async () => {
  for (const colorScheme of ["light", "dark"]) {
    for (const deviceScaleFactor of [1, 1.25, 2]) {
      const context = await browser.newContext({
        viewport: { width: 900, height: 700 },
        colorScheme,
        deviceScaleFactor,
      });
      const page = await context.newPage();
      await page.goto(`${server.origin}/#/`);
      await page.getByRole("link", { name: "资料", exact: true }).waitFor();
      const facts = await dividerFacts(page);
      assert.ok(facts.rules.length >= 2, `${colorScheme} ${deviceScaleFactor} rules`);
      const first = facts.rules[0].colors.join("|");
      const hairline = HAIRLINE[colorScheme];
      for (const rule of facts.rules) {
        assert.equal(rule.colors.join("|"), first, `${colorScheme} ${deviceScaleFactor} ${rule.name}`);
        assert.ok(rule.colors.includes(hairline), `${colorScheme} ${deviceScaleFactor} ${rule.name} ${rule.colors}`);
        assert.ok(rule.thin >= 1 && rule.thin <= Math.floor(deviceScaleFactor) + 1, `${colorScheme} ${deviceScaleFactor} thin ${rule.thin}`);
        for (const color of rule.colors) {
          const onLine = color === hairline || blendOf(color, colorScheme);
          assert.ok(onLine, `${colorScheme} ${deviceScaleFactor} ${color}`);
        }
        if (deviceScaleFactor === 1 || deviceScaleFactor === 2) {
          assert.deepEqual(rule.colors, [hairline], `${colorScheme} ${deviceScaleFactor} ${rule.name}`);
        }
      }
      assert.ok(facts.gaps.length >= 1, `${colorScheme} ${deviceScaleFactor} gaps`);
      for (const gap of facts.gaps) {
        assert.deepEqual(gap, [SIDE[colorScheme]], `${colorScheme} ${deviceScaleFactor} gap ${gap}`);
      }
      await context.close();
    }
  }
});
