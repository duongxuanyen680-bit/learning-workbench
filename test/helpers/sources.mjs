import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 各包目录，路径相对仓库根。 */
export const PACKAGE_DIRS = [
  "packages/domain",
  "packages/modules",
  "packages/dal",
  "worker",
  "packages/local-runtime",
  "apps/web",
  "apps/desktop",
];

function walk(dir, files) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (entry === "node_modules" || entry.startsWith("dist")) {
      continue;
    }
    if (statSync(full).isDirectory()) {
      walk(full, files);
    } else if (/\.tsx?$/.test(full) && !full.endsWith(".d.ts")) {
      files.push(full);
    }
  }
  return files;
}

const parsed = new Map();

/** 一个包的全部源文件：相对路径、语法树、导入路径。 */
export function sourcesOf(packageDir) {
  let sources = parsed.get(packageDir);
  if (!sources) {
    sources = walk(path.join(root, packageDir), []).map((full) => {
      const text = readFileSync(full, "utf8");
      return {
        full,
        file: path.relative(root, full).replaceAll(path.sep, "/"),
        text,
        ast: ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true),
        imports: ts.preProcessFile(text, true, true).importedFiles.map((item) => item.fileName),
      };
    });
    parsed.set(packageDir, sources);
  }
  return sources;
}

export function resolveRelative(from, specifier) {
  const base = path.resolve(path.dirname(from), specifier);
  return [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((item) => existsSync(item) && statSync(item).isFile()) ?? null;
}

/** 返回文件间循环依赖，每个循环是一组首尾相接的相对路径。 */
export function importCycles(packageDir) {
  const sources = sourcesOf(packageDir);
  const byFull = new Map(sources.map((source) => [source.full, source]));
  const done = new Set();
  const cycles = [];
  const visit = (source, trail) => {
    const seenAt = trail.indexOf(source);
    if (seenAt >= 0) {
      cycles.push([...trail.slice(seenAt), source].map((item) => item.file));
      return;
    }
    if (done.has(source)) {
      return;
    }
    for (const specifier of source.imports) {
      const target = specifier.startsWith(".") ? byFull.get(resolveRelative(source.full, specifier)) : undefined;
      if (target) {
        visit(target, [...trail, source]);
      }
    }
    done.add(source);
  };
  for (const source of sources) {
    visit(source, []);
  }
  return cycles;
}

/** 文件顶层声明的函数、常量、类和类型名。 */
export function declaredNames(source) {
  const names = [];
  for (const statement of source.ast.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          names.push(declaration.name.text);
        }
      }
    } else if (statement.name && ts.isIdentifier(statement.name) && !ts.isModuleDeclaration(statement)) {
      names.push(statement.name.text);
    }
  }
  return names;
}
