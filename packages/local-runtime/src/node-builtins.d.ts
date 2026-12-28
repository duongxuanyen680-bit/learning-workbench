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
    constructor(path: string, options?: { readOnly?: boolean });
    readonly isTransaction: boolean;
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }

  export function backup(source: DatabaseSync, path: string, options?: { rate?: number }): Promise<number>;
}

declare module "node:fs" {
  export const constants: { W_OK: number };
  export function copyFileSync(src: string, dest: string): void;
  export function existsSync(path: string): boolean;
  export function mkdtempSync(prefix: string): string;
  export function unlinkSync(path: string): void;
  export function rmdirSync(path: string): void;
  export function statSync(path: string): { size: number };
  export function readdirSync(path: string): string[];
  export function readFileSync(path: string, encoding: "utf8"): string;
}

declare module "node:fs/promises" {
  export function access(path: string, mode?: number): Promise<void>;
  export function link(existingPath: string, newPath: string): Promise<void>;
  export function lstat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean; size: number; dev: number; mtimeMs: number; mode: number }>;
  export function readFile(path: string, encoding: "utf8"): Promise<string>;
  export function readdir(path: string): Promise<string[]>;
  export function unlink(path: string): Promise<void>;
  export function rmdir(path: string): Promise<void>;
  interface FileHandle {
    read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
    writeFile(data: Uint8Array): Promise<void>;
    sync(): Promise<void>;
    close(): Promise<void>;
  }
  export function open(path: string, flags: string, mode?: number): Promise<FileHandle>;
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>;
  export function readFile(path: string): Promise<Uint8Array<ArrayBuffer>>;
  export function realpath(path: string): Promise<string>;
  export function rename(oldPath: string, newPath: string): Promise<void>;
  export function rm(path: string, options?: { force?: boolean; recursive?: boolean; maxRetries?: number; retryDelay?: number }): Promise<void>;
  export function statfs(path: string): Promise<{ bavail: number; bsize: number }>;
  export function stat(path: string): Promise<{ isFile(): boolean }>;
}

declare module "node:crypto" {
  interface Hash {
    update(data: Uint8Array | string): Hash;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: "sha256"): Hash;
  export function randomUUID(): string;
  export function timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;
}

declare module "node:os" {
  export function hostname(): string;
  export function tmpdir(): string;
}

declare module "node:url" {
  export function pathToFileURL(path: string): { href: string };
}

declare module "node:process" {
  const process: {
    readonly pid: number;
    readonly platform: string;
    kill(pid: number, signal: 0): boolean;
    once(event: "exit", listener: () => void): void;
    off(event: "exit", listener: () => void): void;
  };
  export default process;
}

declare module "node:timers" {
  interface Timeout { unref(): this }
  export function setInterval(callback: () => void, ms: number): Timeout;
  export function clearInterval(timer: Timeout): void;
}

declare module "node:timers/promises" {
  export function setTimeout(ms: number): Promise<void>;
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
