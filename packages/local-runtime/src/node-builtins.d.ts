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
}

declare module "node:path" {
  export function join(...parts: string[]): string;
  export function dirname(path: string): string;
  export function isAbsolute(path: string): boolean;
  export function relative(from: string, to: string): string;
  export function resolve(...parts: string[]): string;
  export const sep: string;
}
