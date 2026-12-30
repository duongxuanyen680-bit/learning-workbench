import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, "..");
const distDir = path.join(desktopRoot, "dist");

await mkdir(distDir, { recursive: true });

const bundles = await Promise.all([
  build({
    entryPoints: [path.join(desktopRoot, "src", "mcp.ts")],
    outfile: path.join(distDir, "mcp.cjs"),
    bundle: true,
    metafile: true,
    format: "cjs",
    platform: "node",
    target: "node24",
  }),
  build({
    entryPoints: [path.join(desktopRoot, "src", "main.ts")],
    outfile: path.join(distDir, "main.mjs"),
    bundle: true,
    metafile: true,
    format: "esm",
    platform: "node",
    target: "node24",
    external: ["electron"],
  }),
  build({
    entryPoints: [path.join(desktopRoot, "src", "preload.ts")],
    outfile: path.join(distDir, "preload.cjs"),
    bundle: true,
    metafile: true,
    format: "cjs",
    platform: "node",
    target: "node24",
    external: ["electron"],
  }),
]);

// 根据实际打入程序的依赖收集许可证，不把包管理器或开发目录放进便携包。
const modules = new Map();
for (const bundle of bundles) {
  for (const input of Object.keys(bundle.metafile.inputs)) {
    const match = /^(.*\bnode_modules\/)((?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (match) modules.set(match[2], path.resolve(match[1], match[2]));
  }
}
const notices = await Promise.all([...modules.keys()].sort().map(async (name) =>
  name + "\n" + await readFile(path.join(modules.get(name), "LICENSE"), "utf8")));
await writeFile(path.join(distDir, "MCP-LICENSES.txt"), notices.join("\n\n"));

await copyFile(path.join(desktopRoot, "src", "kaoyan-bridge.py"), path.join(distDir, "kaoyan-bridge.py"));
await copyFile(path.join(desktopRoot, "src", "kaoyan_verify.py"), path.join(distDir, "kaoyan_verify.py"));
