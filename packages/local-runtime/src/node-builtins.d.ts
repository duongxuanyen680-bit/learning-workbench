// 仓库未安装 @types/node，这里只声明 local-runtime 用到的 Node 内建接口。

declare module "node:sqlite" {
  export type SqliteValue = null | number | bigint | string | Uint8Array;
  export type SqliteRow = Record<string, SqliteValue>;

  export class StatementSync {
    all(...params: SqliteValue[]): SqliteRow[];
    get(...params: SqliteValue[]): SqliteRow | undefined;
    run(...params: SqliteValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    columns(): { name: string | null }[];
    readonly sourceSQL: string;
  }

  export class DatabaseSync {
    constructor(path: string);
    readonly isTransaction: boolean;
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}

declare module "node:fs" {
  export function readdirSync(path: string): string[];
  export function readFileSync(path: string, encoding: "utf8"): string;
}

declare module "node:fs/promises" {
  interface FileHandle {
    writeFile(data: Uint8Array): Promise<void>;
    sync(): Promise<void>;
    close(): Promise<void>;
  }
  export function open(path: string, flags: string): Promise<FileHandle>;
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>;
  export function readFile(path: string): Promise<Uint8Array<ArrayBuffer>>;
  export function realpath(path: string): Promise<string>;
  export function rename(oldPath: string, newPath: string): Promise<void>;
  export function rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<void>;
  export function stat(path: string): Promise<{ isFile(): boolean }>;
}

declare module "node:crypto" {
  export function randomUUID(): string;
  export function timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;
}

declare module "node:path" {
  export function join(...parts: string[]): string;
  export function dirname(path: string): string;
  export function isAbsolute(path: string): boolean;
  export function relative(from: string, to: string): string;
  export function resolve(...parts: string[]): string;
  export const sep: string;
}

declare module "node:http" {
  export interface AddressInfo {
    address: string;
    family: string;
    port: number;
  }

  export interface IncomingMessage {
    readonly method?: string;
    readonly url?: string;
    readonly headers: Record<string, string | string[] | undefined>;
    readonly complete: boolean;
    readonly destroyed: boolean;
    pause(): this;
    resume(): this;
    destroy(error?: Error): this;
    on(event: "data", listener: (chunk: Uint8Array) => void): this;
    on(event: "end" | "close" | "aborted", listener: () => void): this;
    on(event: "error", listener: (error: Error) => void): this;
    off(event: string, listener: (...args: never[]) => void): this;
  }

  export interface ServerResponse {
    statusCode: number;
    readonly headersSent: boolean;
    readonly writableEnded: boolean;
    readonly destroyed: boolean;
    setHeader(name: string, value: string | readonly string[]): this;
    write(chunk: Uint8Array | string): boolean;
    end(chunk?: Uint8Array | string): this;
    destroy(error?: Error): this;
    once(event: "drain" | "close", listener: () => void): this;
    on(event: "close", listener: () => void): this;
    off(event: string, listener: (...args: never[]) => void): this;
  }

  export interface Server {
    listen(port: number, host: string, listeningListener?: () => void): this;
    address(): string | AddressInfo | null;
    close(callback?: (error?: Error) => void): this;
    closeAllConnections?(): void;
    once(event: "error", listener: (error: Error) => void): this;
    off(event: string, listener: (...args: never[]) => void): this;
  }

  export function createServer(
    listener: (req: IncomingMessage, res: ServerResponse) => void,
  ): Server;
}
