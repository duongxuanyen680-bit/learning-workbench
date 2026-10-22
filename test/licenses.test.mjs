import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "scripts", "check-licenses.mjs");

function run(cwd) {
  return execFileSync(process.execPath, [script, cwd], { encoding: "utf8" });
}

function fixture(packages) {
  const dir = mkdtempSync(path.join(tmpdir(), "license-"));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "fixture",
    version: "0.0.0",
    license: "MIT",
  }));
  const lockPackages = {
    "": { name: "fixture", version: "0.0.0" },
  };
  for (const pkg of packages) {
    const folder = path.join(dir, "node_modules", ...pkg.name.split("/"));
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "package.json"), JSON.stringify(pkg));
    lockPackages[`node_modules/${pkg.name}`] = { version: pkg.version };
  }
  writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({
    name: "fixture",
    lockfileVersion: 3,
    packages: lockPackages,
  }));
  return dir;
}

test("许可脚本在干净依赖上退出 0", () => {
  const stdout = run(root);
  assert.equal(typeof stdout, "string");
});

test("许可脚本在临时 GPL 夹具上退出非 0", () => {
  const dir = fixture([{ name: "evil-gpl", version: "1.0.0", license: "GPL-3.0" }]);
  try {
    assert.throws(() => run(dir), (error) => {
      assert.notEqual(error.status, 0);
      assert.match(error.stderr.toString(), /GPL-3.0/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("许可脚本对 LGPL 和 MPL 只打印且退出 0", () => {
  const dir = fixture([
    { name: "lesser", version: "1.0.0", license: "LGPL-2.1-only" },
    { name: "mozilla", version: "1.0.0", license: "MPL-2.0" },
  ]);
  try {
    const stdout = run(dir);
    assert.match(stdout, /LGPL-2.1-only/);
    assert.match(stdout, /MPL-2.0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("许可脚本在缺许可证字段时退出非 0", () => {
  const dir = fixture([{ name: "nolicense", version: "1.0.0" }]);
  try {
    assert.throws(() => run(dir), (error) => {
      assert.notEqual(error.status, 0);
      assert.match(error.stderr.toString(), /missing license/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("许可脚本把斜杠写在一起的 GPL 和 LGPL 判为失败", () => {
  const dir = fixture([{ name: "slash-gpl", version: "1.0.0", license: "GPL-3.0/LGPL-2.1" }]);
  try {
    assert.throws(() => run(dir), (error) => {
      assert.notEqual(error.status, 0);
      assert.match(error.stderr.toString(), /GPL-3.0/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("许可脚本把 Library General Public License 当作 LGPL", () => {
  const dir = fixture([
    { name: "old-lgpl", version: "2.0.0", license: "GNU Library General Public License" },
  ]);
  try {
    const stdout = run(dir);
    assert.match(stdout, /Library General Public License/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("许可脚本拒绝 @blocknote/xl- 包名", () => {
  const dir = fixture([{ name: "@blocknote/xl-core", version: "1.0.0", license: "MIT" }]);
  try {
    assert.throws(() => run(dir), (error) => {
      assert.notEqual(error.status, 0);
      assert.match(error.stderr.toString(), /@blocknote\/xl-core/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
