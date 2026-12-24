import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const desktopDir = path.join(root, "apps", "desktop");
const electronBinary = path.join(root, "node_modules", "electron", "dist", "electron");

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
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
  if (!existsSync(electronBinary)) {
    throw new Error(`Missing Electron binary at ${electronBinary}. Run: node node_modules/electron/install.js`);
  }
  const ownedDir = !options.userDataDir;
  const userDataDir = options.userDataDir ?? await mkdtemp(path.join(os.tmpdir(), "workbench-desktop-"));
  const args = [
    desktopDir,
    "--no-sandbox",
    `--user-data-dir=${userDataDir}`,
    ...(options.extraArgs ?? []),
  ];

  const app = await electron.launch({
    executablePath: electronBinary,
    args,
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
      await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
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
        await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

function collectProcessTree(rootPid) {
  const output = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
  const childrenByParent = new Map();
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

async function stopProcessTree(child, getPids) {
  if (child.exitCode !== null) {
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
  if (!existsSync(electronBinary)) {
    throw new Error(`Missing Electron binary at ${electronBinary}. Run: node node_modules/electron/install.js`);
  }
  const ownedDir = !options.userDataDir;
  const userDataDir = options.userDataDir ?? await mkdtemp(path.join(os.tmpdir(), "workbench-noport-"));
  const timeoutMs = options.timeoutMs ?? 15000;
  const settleMs = options.settleMs ?? 1200;

  const electronArgs = [desktopDir, "--no-sandbox", `--user-data-dir=${userDataDir}`];
  const needsXvfb = process.platform === "linux" && !process.env.DISPLAY;
  const command = needsXvfb ? "xvfb-run" : electronBinary;
  const args = needsXvfb ? ["-a", electronBinary, ...electronArgs] : electronArgs;

  const child = spawn(command, args, {
    cwd: root,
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
    const ssOutput = execFileSync("ss", ["-ltnp"], { encoding: "utf8" });
    const pidPatterns = treePids.map((pid) => new RegExp(`\\bpid=${pid}\\b`));
    const listeningLines = ssOutput
      .split(/\r?\n/)
      .filter((line) => pidPatterns.some((pattern) => pattern.test(line)));

    return {
      rootPid,
      treePids,
      ssOutput,
      listeningLines,
      userDataDir,
    };
  } finally {
    await stopProcessTree(child, () => (child.pid ? collectProcessTree(child.pid) : []));
    if (ownedDir && !options.keepUserDataDir) {
      await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
