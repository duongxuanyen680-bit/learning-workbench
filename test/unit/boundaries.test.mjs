import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { root } from "../../scripts/repo.mjs";
import { PACKAGE_DIRS, declaredNames, importCycles, sourcesOf, testDeclarations, unusedExports } from "../helpers/sources.mjs";
import { DUPLICATE_NAMES } from "../helpers/duplicate-names.mjs";

const allSources = PACKAGE_DIRS.flatMap((dir) => sourcesOf(dir));

/** 每个包可以引用的工作区包。箭头只能朝下。 */
const LAYERS = {
  "packages/domain": [],
  "packages/desktop-contract": [],
  "packages/modules": ["@workbench/domain"],
  "packages/dal": ["@workbench/domain"],
  worker: ["@workbench/domain", "@workbench/dal", "@workbench/modules"],
  "packages/local-runtime": ["@workbench/desktop-contract", "@workbench/domain", "@workbench/dal", "@workbench/worker"],
  "apps/web": ["@workbench/desktop-contract", "@workbench/domain"],
  "apps/desktop": ["@workbench/desktop-contract", "@workbench/domain", "@workbench/local-runtime"],
};

/** 网页源码的目录，以及各自可以引用的目录。根目录的 App.tsx 和 main.tsx 组装全部功能，谁都不能引用它们。 */
const BASE = ["platform", "api", "ui"];
const WEB_FOLDERS = {
  platform: [],
  api: [],
  ui: [],
  pages: BASE,
  files: [...BASE, "pages"],
  database: [...BASE, "pages"],
  editor: [...BASE, "pages", "files", "database"],
  library: [...BASE, "pages", "database", "editor"],
  subjects: BASE,
  kaoyan: BASE,
  settings: [...BASE, "subjects", "kaoyan"],
  shell: [...BASE, "pages", "files"],
};

/** 直接写 SQL 的文件。 */
const SQL_FILES = [
  "packages/local-runtime/src/migrate.ts",
  "packages/local-runtime/src/sqlite-d1.ts",
  "packages/local-runtime/src/testing/identity.ts",
  "packages/local-runtime/src/testing/raw-workspace.ts",
];

/** 引用 Electron 的文件。其余的主进程文件不启动 Electron 就能测，新增时先想想能否把数据传进来。 */
const ELECTRON_FILES = [
  "app-menu",
  "assistant",
  "desktop-handlers",
  "desktop-ipc",
  "editor-handshake",
  "local-html-protocol",
  "main",
  "preload",
  "window-guards",
  "window-health",
  "window-state",
  "windows",
  "workbench-protocol",
];

test("包只引用允许的下层包，并在自己的 package.json 里声明", () => {
  const problems = [];
  for (const dir of PACKAGE_DIRS) {
    const manifest = JSON.parse(readFileSync(path.join(root, dir, "package.json"), "utf8"));
    const declared = { ...manifest.dependencies, ...manifest.devDependencies };
    for (const source of sourcesOf(dir)) {
      for (const specifier of source.imports) {
        const name = /^@workbench\/[^/]+/.exec(specifier)?.[0];
        if (name && !LAYERS[dir].includes(name)) {
          problems.push(`${source.file} 不能引用 ${specifier}`);
        } else if (name && declared[name] === undefined) {
          problems.push(`${dir}/package.json 没有声明 ${name}`);
        }
        if (specifier.startsWith(".")) {
          const target = path.relative(root, path.resolve(path.dirname(source.full), specifier)).replaceAll(path.sep, "/");
          if (!target.startsWith(`${dir}/`)) {
            problems.push(`${source.file} 用相对路径越过了包边界：${specifier}`);
          }
        }
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("网页的目录只引用允许的目录", () => {
  const src = "apps/web/src/";
  const folderOf = (file) => (file.slice(src.length).includes("/") ? file.slice(src.length).split("/")[0] : "根目录");
  const problems = [];
  for (const source of sourcesOf("apps/web").filter((item) => item.file.startsWith(src))) {
    const from = folderOf(source.file);
    if (from === "根目录") {
      if (!/\/(App\.tsx|main\.tsx|vite-env\.d\.ts)$/.test(source.file)) {
        problems.push(`${source.file} 要放进对应功能的目录`);
      }
      continue;
    }
    if (WEB_FOLDERS[from] === undefined) {
      problems.push(`${source.file} 所在的目录没有登记依赖`);
      continue;
    }
    for (const specifier of source.imports.filter((item) => item.startsWith("."))) {
      const to = folderOf(path.relative(root, path.resolve(path.dirname(source.full), specifier)).replaceAll(path.sep, "/"));
      if (to !== from && !WEB_FOLDERS[from].includes(to)) {
        problems.push(`${source.file} 不能引用 ${specifier}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("包内没有循环依赖", () => {
  assert.deepEqual(
    PACKAGE_DIRS.flatMap((dir) => importCycles(dir)).map((cycle) => cycle.join(" -> ")),
    [],
  );
});

test("包内文件直接引用所属文件，不绕回自己的 index", () => {
  const problems = allSources.filter((source) => source.imports.some((specifier) => /^\.\/(index)?$/.test(specifier) || specifier === "."));
  assert.deepEqual(problems.map((source) => source.file), []);
});

test("SQL 只写在数据层和运行时的数据库入口", () => {
  const used = allSources.filter((source) => !source.file.startsWith("packages/dal/src/") && source.text.includes(".prepare(")).map((source) => source.file);
  assert.deepEqual(used.sort(), SQL_FILES);
});

test("数据目录里的文件名只写在 data-files，备份和搬移才不会漏掉", () => {
  const home = "packages/local-runtime/src/data-files.ts";
  const names = Array.from(readFileSync(path.join(root, home), "utf8").matchAll(/_FILE = "([^"]+)"/g), (match) => match[1]);
  assert.ok(names.length > 0);
  const problems = allSources.filter((source) => source.file !== home)
    .flatMap((source) => names.filter((name) => source.text.includes(`"${name}"`)).map((name) => `${source.file} 写了 ${name}`));
  assert.deepEqual(problems, []);
});

test("页面只在 api 目录里发请求", () => {
  const used = sourcesOf("apps/web").filter((source) => /\bfetch\(|XMLHttpRequest\(/.test(source.text)).map((source) => source.file);
  assert.deepEqual(used.sort(), ["apps/web/src/api/files.ts", "apps/web/src/api/http.ts"], "在 apps/web/src/api 里按业务加函数，页面调用它");
});

test("页面与桌面主进程只通过约定包往来", () => {
  const channels = sourcesOf("apps/desktop").filter((source) => /["'`]workbench:[a-z]/.test(source.text));
  assert.deepEqual(channels.map((source) => source.file), [], "通道名由 packages/desktop-contract 给出，不要手写");
  const bridges = sourcesOf("apps/web").filter((source) => source.text.includes("workbenchDesktop"));
  assert.deepEqual(bridges.map((source) => source.file), ["apps/web/src/platform/desktop.ts"], "页面用 desktopBridge() 取得桌面能力");
});

test("主进程里只有直接操作窗口、菜单和协议的文件引用 Electron", () => {
  const src = "apps/desktop/src/";
  const users = sourcesOf("apps/desktop").filter((source) => source.imports.includes("electron")).map((source) => source.file.slice(src.length, -3));
  assert.deepEqual(users.sort(), ELECTRON_FILES);
});

test("同名的顶层声明只有一份，例外都写明原因", () => {
  const owners = new Map();
  for (const source of allSources) {
    for (const name of new Set(declaredNames(source))) {
      owners.set(name, [...(owners.get(name) ?? []), source.file]);
    }
  }
  const duplicated = [...owners].filter(([, files]) => files.length > 1);
  const unexplained = duplicated.filter(([name]) => DUPLICATE_NAMES[name] === undefined).map(([name, files]) => `${name}: ${files.join("、")}`);
  assert.deepEqual(unexplained, [], "复用已有实现，或者换一个能区分含义的名字");
  const stale = Object.keys(DUPLICATE_NAMES).filter((name) => (owners.get(name) ?? []).length < 2);
  assert.deepEqual(stale, [], "已经不重复，从 duplicate-names.mjs 删掉");
});

test("测试文件之间没有照抄的函数和数据", () => {
  const copied = [...testDeclarations().values()].filter((places) => places.length > 1);
  assert.deepEqual(copied, [], "移到 test/helpers，各处导入同一份");
});

test("导出都有其他文件、测试或脚本在用", () => {
  const outside = ["test", "scripts", "apps/desktop/scripts"]
    .flatMap((dir) => readdirSync(path.join(root, dir), { recursive: true }).filter((name) => name.endsWith(".mjs")).map((name) => path.join(root, dir, name)))
    .map((file) => readFileSync(file, "utf8"));
  assert.deepEqual(unusedExports(outside.join("\n")), [], "只在本文件用就去掉 export，没人用就删除");
});
