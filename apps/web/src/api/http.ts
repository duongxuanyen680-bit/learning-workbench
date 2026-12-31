import { isRecord } from "@workbench/domain";
import { nullable, record, text, type Reader } from "./read";

/** 请求没成功。status 为 0 表示没连上服务；message 是服务给出的说明，没有就是空字符串。 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** 失败响应的完整内容，不是约定格式时为空对象。 */
  readonly body: Record<string, unknown>;

  constructor(status: number, responseText: string) {
    const body = parseBody(responseText);
    const error = isRecord(body.error) ? body.error : {};
    super(typeof error.message === "string" ? error.message : "");
    this.name = "ApiError";
    this.status = status;
    this.code = typeof error.code === "string" ? error.code : "";
    this.body = body;
  }
}

function parseBody(responseText: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(responseText);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

type Call = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** 空值不写进网址。 */
  query?: Record<string, string | null | undefined>;
  json?: unknown;
  body?: { type: string; text: string };
  headers?: Record<string, string>;
  idempotencyKey?: string;
};

/** 拼接口路径，代入的值会自动编码：path`/api/pages/${id}`。 */
export function path(parts: TemplateStringsArray, ...values: string[]): string {
  return parts.reduce((url, part, index) => url + encodeURIComponent(values[index - 1] ?? "") + part);
}

/** 失败时给人看的一句话：优先用服务给出的说明。 */
export function failureText(error: unknown, fallback: string): string {
  return error instanceof ApiError && error.message.trim() !== "" ? error.message : fallback;
}

/** 发请求。没连上或状态码不是成功时抛 ApiError。 */
export async function send(url: string, call: Call = {}): Promise<Response> {
  const headers = new Headers(call.headers);
  let body: string | undefined;
  if (call.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(call.json);
  } else if (call.body) {
    headers.set("content-type", call.body.type);
    body = call.body.text;
  }
  if (call.idempotencyKey !== undefined) headers.set("Idempotency-Key", call.idempotencyKey);
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(call.query ?? {})) if (value) query.set(key, value);
  const search = query.toString();

  let response: Response;
  try {
    response = await fetch(search ? `${url}?${search}` : url, { method: call.method ?? "GET", headers, body });
  } catch {
    throw new ApiError(0, "");
  }
  if (!response.ok) throw new ApiError(response.status, await response.text().catch(() => ""));
  return response;
}

export async function load<T>(url: string, read: Reader<T>, call?: Call): Promise<T> {
  const response = await send(url, call);
  return read(await response.json());
}

/** 找不到时返回 null，其他失败照常抛出。 */
export async function orNull<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/** 逐页读到底。游标重复说明服务出错，抛错而不是把不完整的结果当成全部。 */
export async function* pagesOf<T>(url: string, read: Reader<T>, query?: Call["query"]): AsyncGenerator<T> {
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const body: Record<string, unknown> = await load(url, record, { query: { ...query, pageSize: "50", cursor } });
    yield read(body);
    cursor = nextCursor(body.nextCursor);
    if (cursor !== null && seen.has(cursor)) throw new Error("接口返回了重复的翻页位置");
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
}

export const nextCursor: Reader<string | null> = nullable(text);
