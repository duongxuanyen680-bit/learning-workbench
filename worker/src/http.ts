import { ModuleDisabledError, ValidationError, type ApiErrorBody } from "@workbench/domain";

export function jsonError(status: number, code: string, message: string): Response {
  const body: ApiErrorBody = { error: { code, message } };
  return Response.json(body, { status });
}

export function mapError(error: unknown): Response {
  if (error instanceof ModuleDisabledError) {
    return jsonError(403, error.code, error.message);
  }
  if (error instanceof ValidationError) {
    return jsonError(400, error.code, error.message);
  }
  console.error(error instanceof Error ? (error.stack ?? error.message) : "unknown error");
  return jsonError(500, "INTERNAL", "Internal error");
}
