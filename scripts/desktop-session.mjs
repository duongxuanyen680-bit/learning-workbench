import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";
import { realTmpdir } from "./test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const desktopDir = path.join(root, "apps", "desktop");

export const electronBinary = path.join(
  root,
  "node_modules",
  "electron",
  "dist",
  process.platform === "win32" ? "electron.exe" : "electron",
);

/** 设为解压后的 workbench.exe 时，桌面用例改为验证便携包，并保持沙箱开启。 */
export const packagedApp = process.env.WORKBENCH_PACKAGED_APP || null;
export const desktopProcessMarker = packagedApp ? path.dirname(packagedApp) : path.join(root, "node_modules", "electron");

export function desktopLaunch(userDataDir) {
  const args = [`--user-data-dir=${userDataDir}`];
  if (packagedApp) return { command: packagedApp, args: process.platform === "win32" ? args : ["--no-sandbox", ...args] };
  return { command: electronBinary, args: [desktopDir, "--no-sandbox", ...args] };
}

export function resolvePythonBin() {
  return process.platform === "win32" ? "python" : "python3";
}

export function resolveKaoyanRepo() {
  if (process.env.KAOYAN_SKILLS_REPO && existsSync(process.env.KAOYAN_SKILLS_REPO)) {
    return process.env.KAOYAN_SKILLS_REPO;
  }
  return path.resolve(root, "..", "kaoyan-skills");
}

function cleanEnv(extra = {}) {
  const env = {
    WORKBENCH_DISABLE_EXTERNAL_OPEN: "1",
    ...process.env,
    ...extra,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function attachLineCollector(stream, target) {
  if (!stream) {
    return;
  }
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() ?? "";
    for (const line of parts) {
      if (line.length > 0) {
        target.push(line);
      }
    }
  });
  stream.on("end", () => {
    if (buffer.length > 0) {
      target.push(buffer);
      buffer = "";
    }
  });
}

export async function launchDesktopSession(options = {}) {
  const ownedDir = !options.userDataDir;
  const userDataDir = options.userDataDir ?? await mkdtemp(path.join(realTmpdir(), "workbench-desktop-"));
  const { command, args } = desktopLaunch(userDataDir);
  if (!existsSync(command)) {
    throw new Error(`Missing Electron binary at ${command}. Run: node node_modules/electron/install.js`);
  }

  const app = await electron.launch({
    executablePath: command,
    args: [...args, ...(options.extraArgs ?? [])],
    env: cleanEnv(options.env),
  });

  const stdoutLines = [];
  const stderrLines = [];
  const proc = app.process();
  attachLineCollector(proc.stdout, stdoutLines);
  attachLineCollector(proc.stderr, stderrLines);

  let page;
  try {
    page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
  } catch (error) {
    await app.close().catch(() => undefined);
    if (ownedDir) {
      await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
    throw error;
  }

  let closed = false;
  return {
    app,
    page,
    userDataDir,
    stdoutLines,
    stderrLines,
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      await app.close().catch(() => undefined);
      if (ownedDir && !options.keepUserDataDir) {
        await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
      }
    },
  };
}

export function collectProcessTree(rootPid) {
  const childrenByParent = new Map();
  let output = "";
  if (process.platform === "win32") {
    output = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }",
      ],
      { encoding: "utf8" },
    );
  } else {
    output = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
  }
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const [pidText, ppidText] = trimmed.split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) {
      continue;
    }
    const list = childrenByParent.get(ppid) ?? [];
    list.push(pid);
    childrenByParent.set(ppid, list);
  }
  const visited = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const child of childrenByParent.get(current) ?? []) {
      if (!visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
    }
  }
  return [...visited].sort((a, b) => a - b);
}

export function listProcesses(pattern) {
  if (process.platform === "win32") {
    const raw = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | ForEach-Object { if ($_.CommandLine) { \"$($_.ProcessId)\t$($_.ParentProcessId)\t$($_.CommandLine)\" } }",
      ],
      { encoding: "utf8" },
    );
    const needle = pattern.toLowerCase();
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line.toLowerCase().includes(needle))
      .map((line) => {
        const firstTab = line.indexOf("\t");
        const secondTab = firstTab >= 0 ? line.indexOf("\t", firstTab + 1) : -1;
        const pid = Number(firstTab >= 0 ? line.slice(0, firstTab) : line.split(/\s+/)[0]);
        const ppid = Number(secondTab >= 0 ? line.slice(firstTab + 1, secondTab) : 0);
        return { pid, ppid, line: secondTab >= 0 ? line.slice(secondTab + 1) : line };
      })
      .filter((item) => Number.isInteger(item.pid) && item.pid !== process.pid);
  }
  const output = execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" });
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes(pattern) && !line.includes("ps -eo"))
    .map((line) => {
      const m = line.match(/^(\d+)\s+(\d+)\s+([\s\S]*)$/);
      return m ? { pid: Number(m[1]), ppid: Number(m[2]), line: m[3] } : { pid: Number(line.split(/\s+/)[0]), ppid: 0, line };
    });
}

export function queryListeningPortsForPids(treePids) {
  if (process.platform === "win32") {
    const output = execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8" });
    const pidSet = new Set(treePids.map(String));
    const listeningLines = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => {
        if (!line.startsWith("TCP")) {
          return false;
        }
        const parts = line.split(/\s+/);
        return parts.length >= 5 && parts[3].toUpperCase() === "LISTENING" && pidSet.has(parts[4]);
      });
    return { rawOutput: output, listeningLines };
  }
  const output = execFileSync("ss", ["-ltnp"], { encoding: "utf8" });
  const pidPatterns = treePids.map((pid) => new RegExp(`\\bpid=${pid}\\b`));
  const listeningLines = output
    .split(/\r?\n/)
    .filter((line) => pidPatterns.some((pattern) => pattern.test(line)));
  return { rawOutput: output, listeningLines };
}

export async function stopProcessTree(child, getPids) {
  if (child.exitCode !== null) {
    return;
  }
  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    const deadline = Date.now() + 3000;
    while (child.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return;
  }
  const pids = getPids();
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already exited
    }
  }
  const deadline = Date.now() + 3000;
  while (child.exitCode === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (child.exitCode === null) {
    for (const pid of getPids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
}

export async function probeProductListeningPorts(options = {}) {
  const binary = options.executablePath ?? packagedApp ?? electronBinary;
  if (!existsSync(binary)) {
    throw new Error(`Missing Electron binary at ${binary}. Run: node node_modules/electron/install.js`);
  }
  const ownedDir = !options.userDataDir;
  const userDataDir = options.userDataDir ?? await mkdtemp(path.join(realTmpdir(), "workbench-noport-"));
  const timeoutMs = options.timeoutMs ?? 15000;
  const settleMs = options.settleMs ?? 1200;

  const electronArgs = options.executablePath
    ? ["--no-sandbox", `--user-data-dir=${userDataDir}`]
    : desktopLaunch(userDataDir).args;
  const needsXvfb = process.platform === "linux" && !process.env.DISPLAY;
  const command = needsXvfb ? "xvfb-run" : binary;
  const args = needsXvfb ? ["-a", binary, ...electronArgs] : electronArgs;

  const child = spawn(command, args, {
    cwd: options.executablePath ? realTmpdir() : root,
    env: cleanEnv(options.env),
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stderrLines = [];
  attachLineCollector(child.stderr, stderrLines);

  try {
    const sqlitePath = path.join(userDataDir, "workbench.sqlite");
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(sqlitePath)) {
      if (child.exitCode !== null) {
        throw new Error(`Electron exited early with code ${child.exitCode}: ${stderrLines.join(" | ")}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${sqlitePath}: ${stderrLines.join(" | ")}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    await new Promise((resolve) => setTimeout(resolve, settleMs));
    if (child.exitCode !== null) {
      throw new Error(`Electron exited during settle with code ${child.exitCode}: ${stderrLines.join(" | ")}`);
    }

    const rootPid = child.pid;
    const treePids = collectProcessTree(rootPid);
    const { rawOutput, listeningLines } = queryListeningPortsForPids(treePids);

    return {
      rootPid,
      treePids,
      ssOutput: rawOutput,
      listeningLines,
      userDataDir,
    };
  } finally {
    await stopProcessTree(child, () => (child.pid ? collectProcessTree(child.pid) : []));
    if (ownedDir && !options.keepUserDataDir) {
      await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  }
}
