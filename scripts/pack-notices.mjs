/** 原生包的第三方许可声明：链进两个程序的 Rust 包，和打进界面页面的 npm 包。 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { listFiles } from "./pack-info.mjs";
import { root } from "./repo.mjs";

const RUST_DIR = path.join(root, "rust");
const LICENSE_FILE_RE = /^(licen[cs]e|copying|copyright|notice|unlicense)/i;

/** 发布的包里没带许可原文的，从它们的源码仓库取来放在 rust/licenses。 */
const SUPPLIED = {
  "clipboard-win": ["clipboard-win.txt"],
  dlopen2: ["dlopen2.txt"],
  "webview2-com": ["webview2-rs.txt"],
  // 带着微软的 WebView2LoaderStatic.lib，和 NuGet 包 Microsoft.Web.WebView2 1.0.3800.47 里的相同。
  "webview2-com-sys": ["webview2-rs.txt", "WebView2Loader.txt"],
};

function run(program, args) {
  return execFileSync(program, args, { cwd: RUST_DIR, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
}

function licenseFiles(dir, declared) {
  const files = readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (!LICENSE_FILE_RE.test(entry.name)) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full).map((rel) => path.join(full, rel)) : [full];
  });
  if (declared) files.push(path.resolve(dir, declared));
  return [...new Set(files)].sort();
}

function rustPackages(triple) {
  const tree = run("cargo", [
    "tree", "--locked", "--edges", "normal,no-proc-macro", "--target", triple,
    "-p", "workbench-app", "-p", "workbench-desktop", "--prefix", "none", "--format", "{p}",
  ]);
  const linked = new Set(tree.split("\n").map((line) => line.split(" ", 2).join(" ")));
  const metadata = JSON.parse(run("cargo", ["metadata", "--format-version", "1", "--locked"]));
  const crates = metadata.packages
    // source 为空的是本仓库自己的包。
    .filter((pkg) => pkg.source !== null && linked.has(`${pkg.name} v${pkg.version}`))
    .map((pkg) => ({
      name: `${pkg.name} ${pkg.version}`,
      license: pkg.license ?? "见许可文件",
      files: [
        ...licenseFiles(path.dirname(pkg.manifest_path), pkg.license_file),
        ...(SUPPLIED[pkg.name] ?? []).map((name) => path.join(RUST_DIR, "licenses", name)),
      ],
      // MPL 要求告诉使用者源码在哪里。
      source: `https://crates.io/crates/${pkg.name}/${pkg.version}`,
    }));
  const apache = path.join(run("rustc", ["--print", "sysroot"]).trim(), "share", "doc", "rust", "licenses", "Apache-2.0.txt");
  return [{ name: "Rust 标准库", license: "MIT OR Apache-2.0", files: existsSync(apache) ? [apache] : [] }, ...crates];
}

/** 按锁文件走一遍前端的运行依赖。本仓库自己的工作区包只看它们的依赖。 */
function webPackages() {
  const { packages } = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
  // 和 Node 一样，从自己的 node_modules 一层层向上找。
  const locate = (from, name) => {
    for (let base = from; ; base = base.slice(0, Math.max(base.lastIndexOf("/node_modules/"), 0))) {
      const key = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
      if (packages[key]) return packages[key].link ? packages[key].resolved : key;
      if (!base) return null;
    }
  };
  const seen = new Set(["apps/web"]);
  // Set 在遍历中加进的元素也会被走到。
  for (const from of seen) {
    const { dependencies, peerDependencies } = packages[from];
    for (const name of Object.keys({ ...dependencies, ...peerDependencies })) {
      if (name.startsWith("@types/")) continue;
      const key = locate(from, name);
      if (key) seen.add(key);
      else if (dependencies?.[name]) throw new Error(`package-lock.json 里找不到 ${from} 依赖的 ${name}`);
    }
  }
  return [...seen].filter((key) => key.includes("node_modules/")).sort().map((key) => {
    const dir = path.join(root, key);
    const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    return { name: `${manifest.name} ${manifest.version}`, license: manifest.license ?? "见许可文件", files: licenseFiles(dir) };
  });
}

/** 返回声明全文和没带许可文件的包。同样的许可原文只收一次。 */
export function thirdPartyNotices(triple) {
  const rust = rustPackages(triple);
  const web = webPackages();
  const texts = new Map();
  for (const pkg of [...rust, ...web]) {
    for (const file of pkg.files) {
      const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n").trim();
      const users = texts.get(text) ?? new Set();
      texts.set(text, users.add(pkg.name));
    }
  }
  const row = (pkg) => `- ${pkg.name}：${pkg.license}${pkg.files.length ? "" : "（包内没有许可文件）"}${pkg.source ? ` ${pkg.source}` : ""}`;
  const text = [
    "第三方许可声明",
    "resources/web 里的 PDF.js 字体和字符映射目录另带各自的许可文件。",
    `一、编进 workbench 和 workbench-mcp 的 Rust 包（${triple}）`,
    rust.map(row).join("\n"),
    "二、打进界面页面的 npm 包",
    web.map(row).join("\n"),
    "三、许可原文",
    ...[...texts].map(([body, users]) => `${"=".repeat(72)}\n适用于：${[...users].join("、")}\n${"=".repeat(72)}\n\n${body}`),
  ].join("\n\n");
  return { text: `${text}\n`, missing: [...rust, ...web].filter((pkg) => !pkg.files.length).map((pkg) => `${pkg.name}（${pkg.license}）`) };
}
