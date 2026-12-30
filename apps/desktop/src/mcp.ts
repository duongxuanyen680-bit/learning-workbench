import { version } from "../package.json";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { callDesktop, parseSuggestion, tools, type ToolName } from "./mcp-channel";

const server = new Server({ name: "learning-workbench", version }, {
  capabilities: { tools: {} },
  instructions: "使用 workbench_setup 完成初次配置，用 workbench_status 核对结果。脚本信任和写回权限只能由用户在工作台确认。",
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.entries(tools).map(([name, description]) => ({
    name, description,
    inputSchema: {
      type: "object" as const, additionalProperties: false,
      properties: name === "workbench_setup" ? {
        profilePath: { type: "string", description: "个人题库 profile.json 的绝对路径，须与 skillsRoot 一起传入" },
        skillsRoot: { type: "string", description: "本机 kaoyan-skills 根目录，须与 profilePath 一起传入" },
      } : {},
    },
    annotations: { readOnlyHint: name !== "workbench_setup", destructiveHint: false, openWorldHint: false },
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const paths = parseSuggestion(params.name, params.arguments);
  const result = Object.hasOwn(tools, params.name) && paths !== false
    ? await callDesktop(process.argv[2], params.name as ToolName, paths)
    : { error: "工具名或参数不正确。仅 workbench_setup 可选填 profile.json 和 kaoyan-skills 的本机绝对路径。" };
  return {
    isError: !!result.error,
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
  };
});

void server.connect(new StdioServerTransport());
