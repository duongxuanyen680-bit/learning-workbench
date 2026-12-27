import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function runNpm(args, options = {}) {
  const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(npmCli)) return execFileSync(process.execPath, [npmCli, ...args], options);
  if (process.platform === "win32") return execFileSync("npm.cmd", args, { ...options, shell: true });
  return execFileSync("npm", args, options);
}

export function realTmpdir() {
  return realpathSync.native(os.tmpdir());
}

export function shouldKeepTestArtifacts() {
  return process.env.WORKBENCH_KEEP_TEST_ARTIFACTS === "1";
}

export function createTestArtifactsDir(suiteName) {
  const base = process.env.WORKBENCH_TEST_ARTIFACTS_DIR ?? path.join(realTmpdir(), "workbench-test-artifacts");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, `${suiteName}-`));
}

export function createDirSymlink(target, linkPath) {
  return symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

export async function tryCreateFileSymlink(target, linkPath) {
  try {
    await symlink(target, linkPath, "file");
    return { created: true, reason: null };
  } catch (error) {
    if (process.platform !== "win32" || process.env.WORKBENCH_REQUIRE_FILE_SYMLINK === "1" ||
        (error.code !== "EPERM" && error.code !== "EACCES")) {
      throw error;
    }
    return { created: false, reason: "WINDOWS_FILE_SYMLINK_UNAVAILABLE" };
  }
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

/** Python 包装器：记录 argv 与 PYTHONDONTWRITEBYTECODE，并可选安装 audit hook 记录对 TARGET 目录的访问。 */
export async function createPythonAuditWrapper(dir, realPythonExe, { audit } = { audit: false }) {
  if (process.platform === "win32") {
    const hookDir = path.join(dir, audit ? "audit-site" : "log-site");
    await mkdir(hookDir, { recursive: true });
    const lines = [
      "import os, sys, json",
      "if sys.argv and sys.argv[0] != '-c' and os.environ.get('KAOYAN_ARGV_LOG'):",
      "    with open(os.environ['KAOYAN_ARGV_LOG'], 'a', encoding='utf-8') as fh:",
      "        orig = list(getattr(sys, 'orig_argv', []))",
      "        target = os.path.normcase(os.path.abspath(sys.argv[0]))",
      "        idx = next((i for i in range(1, len(orig)) if orig[i] == sys.argv[0] or (not orig[i].startswith('-') and os.path.normcase(os.path.abspath(orig[i])) == target)), -1)",
      "        flags = [a for a in orig[1:idx] if a.startswith('-')] if idx > 0 else []",
      "        argv = flags + list(sys.argv)",
      "        fh.write(json.dumps({'argv': argv, 'cwd': os.getcwd(), 'noB': os.environ.get('PYTHONDONTWRITEBYTECODE'), 'utf8': os.environ.get('PYTHONUTF8'), 'profile': os.environ.get('KAOYAN_PROFILE')}) + '\\n')",
    ];
    if (audit) {
      lines.push(
        "LOG = os.environ.get('KAOYAN_AUDIT_LOG', '')",
        "TARGET_RAW = os.environ.get('KAOYAN_DISABLED_DIR', '')",
        "TARGET = os.path.realpath(TARGET_RAW) if TARGET_RAW else ''",
        "def _hook(event, args):",
        "    if not LOG or not TARGET:",
        "        return",
        "    if event in ('open', 'os.listdir', 'os.scandir', 'os.mkdir', 'os.remove', 'os.rename', 'os.stat') and args:",
        "        p = args[0]",
        "        if isinstance(p, int) or p is None:",
        "            return",
        "        try:",
        "            rp = os.path.realpath(os.fsdecode(p))",
        "        except Exception:",
        "            return",
        "        if rp.lower() == TARGET.lower() or rp.lower().startswith(TARGET.lower() + os.sep):",
        "            with open(LOG, 'a', encoding='utf-8') as fh:",
        "                fh.write(event + ' ' + rp + '\\n')",
        "sys.addaudithook(_hook)",
      );
    }
    await writeFile(path.join(hookDir, "sitecustomize.py"), lines.join("\n") + "\n", "utf8");
    return { pythonBin: realPythonExe, siteDir: hookDir };
  }
  const wrapper = path.join(dir, audit ? "audit-python.sh" : "log-python.sh");
  const lines = ["import os, sys, json, runpy"];
  lines.push(
    "if os.environ.get('KAOYAN_ARGV_LOG'):",
    "    with open(os.environ['KAOYAN_ARGV_LOG'], 'a', encoding='utf-8') as fh:",
    "        fh.write(json.dumps({'argv': sys.argv[1:], 'cwd': os.getcwd(), 'noB': os.environ.get('PYTHONDONTWRITEBYTECODE'), 'utf8': os.environ.get('PYTHONUTF8'), 'profile': os.environ.get('KAOYAN_PROFILE')}) + '\\n')",
  );
  if (audit) {
    lines.push(
      "LOG = os.environ.get('KAOYAN_AUDIT_LOG', '')",
      "TARGET_RAW = os.environ.get('KAOYAN_DISABLED_DIR', '')",
      "TARGET = os.path.realpath(TARGET_RAW) if TARGET_RAW else ''",
      "def _hook(event, args):",
      "    if not LOG or not TARGET:",
      "        return",
      "    if event in ('open', 'os.listdir', 'os.scandir', 'os.mkdir', 'os.remove', 'os.rename', 'os.stat') and args:",
      "        p = args[0]",
      "        if isinstance(p, int) or p is None:",
      "            return",
      "        try:",
      "            rp = os.path.realpath(os.fsdecode(p))",
      "        except Exception:",
      "            return",
      "        if rp == TARGET or rp.startswith(TARGET + os.sep):",
      "            with open(LOG, 'a', encoding='utf-8') as fh:",
      "                fh.write(event + ' ' + rp + '\\n')",
      "sys.addaudithook(_hook)",
    );
  }
  lines.push(
    "argv = sys.argv[1:]",
    "while argv and argv[0].startswith('-'):",
    "    argv = argv[1:]",
    "sys.argv = argv",
    "runpy.run_path(argv[0], run_name='__main__')",
  );
  const hook = lines.join("\n");
  await writeFile(wrapper, `#!/bin/sh\nexec ${shellQuote(realPythonExe)} -B -c ${shellQuote(hook)} "$@"\n`, "utf8");
  await chmod(wrapper, 0o755);
  return { pythonBin: wrapper, siteDir: null };
}
