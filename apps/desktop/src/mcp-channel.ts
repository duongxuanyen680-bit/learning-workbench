import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { basename, isAbsolute, resolve } from "node:path";
import { hasCode, replaceFile } from "@workbench/local-runtime/workspace-files";

export const tools = {
  workbench_status: "检查学习工作台的资料库、镜像、备份和考研连接状态。不会返回本地路径。",
  workbench_setup: "一键配置当前工作台。保留已有设置，检查每日备份，查找考研台账。优先不传参数。已有题库不在常用位置时，可同时建议 profile.json 和 kaoyan-skills 的本机绝对路径。须由本人在桌面确认后才会读取并运行。",
  workbench_study_summary: "读取已连接考研台账的科目、题量和周练数量。没有题目正文或答案。",
  workbench_diagnostics: "获取最近十条本地诊断的时间、阶段、状态及错误码。",
};
export type ToolName = keyof typeof tools;
export type ToolResult = { error?: string; [key: string]: unknown };

export interface SuggestedPaths { profilePath: string; skillsRoot: string }

// 两端共用同一份校验。只接受成对的本机路径，禁止指定解释器、命令或网络共享。
export function parseSuggestion(name: unknown, args: unknown): SuggestedPaths | undefined | false {
  if (args === undefined) return undefined;
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const keys = Object.keys(args);
  if (keys.length === 0) return undefined;
  if (name !== "workbench_setup" || keys.length !== 2 || !keys.includes("profilePath") || !keys.includes("skillsRoot")) return false;
  const { profilePath, skillsRoot } = args as SuggestedPaths;
  for (const path of [profilePath, skillsRoot]) {
    if (typeof path !== "string" || path.length > 1024 || !isAbsolute(path) ||
        /[\x00-\x1f\x7f\u2028-\u202e\u2066-\u2069]/.test(path) || /^[\\/]{2}/.test(path)) return false;
    if (process.platform === "win32" && !/^[a-z]:[\\/][^:]*$/i.test(path)) return false;
  }
  if (basename(profilePath) !== "profile.json" ||
      !/^(kaoyan-skills(-main)?|\.codex|\.agents|\.claude)$/.test(basename(skillsRoot))) return false;
  return { profilePath: resolve(profilePath), skillsRoot: resolve(skillsRoot) };
}

interface WorkspaceScope { dataDir: string; workspaceId: string }
interface Grant extends WorkspaceScope { endpoint: string; secret: string }

const offline = "请打开学习工作台，在「设置 → 连接 Agent」中为当前资料库启用 MCP。";
const failed = { error: "操作未完成，请在工作台中查看当前资料库和配置状态。" };

// Windows 使用命名管道，Linux 使用抽象 Unix 套接字，均不监听网络端口。
function address(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("无效的本地连接");
  return process.platform === "win32" ? "\\\\.\\pipe\\learning-workbench-" + id : "\0learning-workbench-" + id;
}

// 每次连接只允许一条指令，不能转发任意 API 请求，也不能传入解释器。
function receive(socket: Socket, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    socket.on("error", reject);
    socket.once("close", () => reject(new Error("连接已关闭")));
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      data += chunk;
      if (data.length > limit) socket.destroy();
      else if (data.includes("\n")) resolve(data.slice(0, data.indexOf("\n")));
    });
  });
}

export async function callDesktop(file: string, name: ToolName, paths?: SuggestedPaths): Promise<ToolResult> {
  let socket: Socket | undefined;
  try {
    const grant: Grant = JSON.parse(await readFile(file, "utf8"));
    socket = createConnection(address(grant.endpoint));
    socket.setTimeout(120_000, () => socket?.destroy());
    const reply = receive(socket, 65536);
    socket.write(JSON.stringify({ secret: grant.secret, name, paths }) + "\n");
    return JSON.parse(await reply);
  } catch {
    return { error: offline };
  } finally {
    socket?.destroy();
  }
}

export class AgentChannel {
  private server: Server | null = null;
  private scope: WorkspaceScope | null = null;

  constructor(
    private readonly file: string,
    private readonly current: () => WorkspaceScope | null,
    private readonly run: (name: ToolName, paths?: SuggestedPaths) => Promise<ToolResult>,
  ) {}

  get enabled() {
    const active = this.current();
    return !!active && active.workspaceId === this.scope?.workspaceId && active.dataDir === this.scope.dataDir;
  }

  async resume() {
    const saved: Grant = JSON.parse(await readFile(this.file, "utf8"));
    if (typeof saved.secret !== "string" || typeof saved.endpoint !== "string") return;
    const active = this.current();
    if (active && active.workspaceId === saved.workspaceId && active.dataDir === saved.dataDir) await this.enable();
  }

  async enable() {
    const scope = this.current();
    if (!scope) throw new Error("当前资料库不可用");
    if (this.enabled) return;
    const grant: Grant = { ...scope, endpoint: randomUUID(), secret: randomUUID() };
    const server = createServer((socket) => {
      socket.setTimeout(5000, () => socket.destroy());
      void receive(socket, 8192).then(async (line) => {
        const request = JSON.parse(line);
        if (server !== this.server || !this.enabled || request.secret !== grant.secret ||
            typeof request.name !== "string" || !Object.hasOwn(tools, request.name)) {
          socket.destroy();
          return;
        }
        const paths = parseSuggestion(request.name, request.paths);
        if (paths === false) {
          socket.destroy();
          return;
        }
        socket.setTimeout(0);
        const result = await this.run(request.name, paths);
        socket.end(JSON.stringify(result) + "\n");
      }).catch(() => socket.end(JSON.stringify(failed) + "\n"));
    });
    server.maxConnections = 8;
    try {
      await new Promise<void>((resolve, reject) => {
        server.on("error", reject);
        server.listen(address(grant.endpoint), resolve);
      });
      await replaceFile(this.file, JSON.stringify(grant) + "\n");
      this.stop();
      this.scope = scope;
      this.server = server;
    } catch (error) {
      server.close();
      throw error;
    }
  }

  stop() {
    this.server?.close();
    this.server = null;
    this.scope = null;
  }

  async disable() {
    this.stop();
    await unlink(this.file).catch((error) => {
      if (!hasCode(error, "ENOENT")) throw error;
    });
  }
}
