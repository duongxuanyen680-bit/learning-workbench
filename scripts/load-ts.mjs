import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ts = createRequire(import.meta.url)("typescript");

export async function resolve(specifier, context, nextResolve) {
  if (!specifier.startsWith(".") || /\.(?:js|mjs|cjs|ts|tsx|json)$/.test(specifier)) {
    return nextResolve(specifier, context);
  }
  const parent = context.parentURL ?? "";
  if (!parent.endsWith(".ts") && !parent.endsWith(".tsx")) {
    return nextResolve(specifier, context);
  }
  return nextResolve(`${specifier}.ts`, context);
}

export async function load(url, context, nextLoad) {
  const path = url.split("?")[0] ?? url;
  if (!path.endsWith(".ts") && !path.endsWith(".tsx")) {
    return nextLoad(url, context);
  }
  const source = await readFile(fileURLToPath(path), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: fileURLToPath(path),
  });
  return { format: "module", source: output.outputText, shortCircuit: true };
}
