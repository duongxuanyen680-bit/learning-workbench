import type { CustomScheme, Protocol } from "electron";

export const WORKBENCH_SCHEME = "workbench";
export const WORKBENCH_HOST = "app";
export const WORKBENCH_ORIGIN = `${WORKBENCH_SCHEME}://${WORKBENCH_HOST}`;
export const WORKBENCH_ENTRY_URL = `${WORKBENCH_ORIGIN}/`;

export const WORKBENCH_SCHEME_PRIVILEGE: CustomScheme = {
  scheme: WORKBENCH_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
  },
};

export type WorkbenchProtocolRequest = Request & {
  readonly initiatorOrigin?: string;
};

export interface ApiOriginObservation {
  pathname: string;
  initiatorOrigin: string | undefined;
  originHeader: string | null;
  allowed: boolean;
}

export function isAllowedApiOrigin(
  initiatorOrigin: string | undefined,
  originHeader: string | null,
): boolean {
  if (initiatorOrigin !== WORKBENCH_ORIGIN) {
    return false;
  }
  if (originHeader !== null && originHeader !== "" && originHeader !== WORKBENCH_ORIGIN) {
    return false;
  }
  return true;
}

export function isAllowedNavigationUrl(targetUrl: string): boolean {
  try {
    const url = new URL(targetUrl);
    return url.protocol === `${WORKBENCH_SCHEME}:` && url.host === WORKBENCH_HOST;
  } catch {
    return false;
  }
}

export function registerWorkbenchScheme(electronProtocol: Protocol): void {
  electronProtocol.registerSchemesAsPrivileged([WORKBENCH_SCHEME_PRIVILEGE]);
}

export async function handleWorkbenchRequest(
  request: WorkbenchProtocolRequest,
  runtimeFetch: (req: Request) => Promise<Response>,
  onApiOrigin?: (observation: ApiOriginObservation) => void,
  desktopApiFetch?: (req: Request) => Promise<Response>,
  kaoyanApiFetch?: (req: Request) => Promise<Response>,
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  if (url.protocol !== `${WORKBENCH_SCHEME}:` || url.host !== WORKBENCH_HOST) {
    return new Response("Not Found", { status: 404 });
  }

  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
    const initiatorOrigin = request.initiatorOrigin;
    const originHeader = request.headers.get("origin");
    const allowed = isAllowedApiOrigin(initiatorOrigin, originHeader);
    onApiOrigin?.({
      pathname: url.pathname,
      initiatorOrigin,
      originHeader,
      allowed,
    });
    if (!allowed) {
      return Response.json(
        { error: { code: "FORBIDDEN", message: "Forbidden origin" } },
        { status: 403 },
      );
    }
    if (
      desktopApiFetch !== undefined &&
      (url.pathname === "/api/desktop" || url.pathname.startsWith("/api/desktop/"))
    ) {
      return desktopApiFetch(request);
    }
    if (
      kaoyanApiFetch !== undefined &&
      (url.pathname === "/api/kaoyan" || url.pathname.startsWith("/api/kaoyan/"))
    ) {
      return kaoyanApiFetch(request);
    }
    return runtimeFetch(request);
  }

  return runtimeFetch(request);
}

export function installWorkbenchProtocol(
  electronProtocol: Protocol,
  runtimeFetch: (req: Request) => Promise<Response>,
  onApiOrigin?: (observation: ApiOriginObservation) => void,
  desktopApiFetch?: (req: Request) => Promise<Response>,
  kaoyanApiFetch?: (req: Request) => Promise<Response>,
): void {
  electronProtocol.handle(WORKBENCH_SCHEME, (request) =>
    handleWorkbenchRequest(request, runtimeFetch, onApiOrigin, desktopApiFetch, kaoyanApiFetch),
  );
}
