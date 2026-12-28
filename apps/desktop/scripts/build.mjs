import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, "..");
const distDir = path.join(desktopRoot, "dist");

await mkdir(distDir, { recursive: true });

await Promise.all([
  build({
    entryPoints: [path.join(desktopRoot, "src", "main.ts")],
    outfile: path.join(distDir, "main.mjs"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    external: ["electron"],
  }),
  build({
    entryPoints: [path.join(desktopRoot, "src", "preload.ts")],
    outfile: path.join(distDir, "preload.cjs"),
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node24",
    external: ["electron"],
  }),
]);

await copyFile(path.join(desktopRoot, "src", "kaoyan-bridge.py"), path.join(distDir, "kaoyan-bridge.py"));
await copyFile(path.join(desktopRoot, "src", "kaoyan_verify.py"), path.join(distDir, "kaoyan_verify.py"));
