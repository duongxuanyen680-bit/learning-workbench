import { isRecord } from "@workbench/domain";

/** 从接口返回的内容里读出一种数据，形状不对就抛错。 */
export type Reader<T> = (value: unknown) => T;

function mismatch(expected: string): never {
  throw new Error(`接口返回的内容不对，应为 ${expected}`);
}

export const text: Reader<string> = (value) => (typeof value === "string" ? value : mismatch("文字"));
export const count: Reader<number> = (value) => (typeof value === "number" ? value : mismatch("数字"));
export const flag: Reader<boolean> = (value) => (typeof value === "boolean" ? value : mismatch("真假值"));
export const record: Reader<Record<string, unknown>> = (value) => (isRecord(value) ? value : mismatch("对象"));
/** 内容由使用者自己解释，这里只要求它存在。 */
export const present: Reader<unknown> = (value) => (value === undefined ? mismatch("必填内容") : value);

export function nullable<T>(read: Reader<T>): Reader<T | null> {
  return (value) => (value === null ? null : read(value));
}

export function optional<T>(read: Reader<T>): Reader<T | undefined> {
  return (value) => (value === undefined ? undefined : read(value));
}

export function oneOf<const T extends string>(values: readonly T[]): Reader<T> {
  return (value) => values.find((item) => item === value) ?? mismatch(values.join("、"));
}

export function listOf<T>(read: Reader<T>): Reader<T[]> {
  return (value) => (Array.isArray(value) ? value.map((item) => read(item)) : mismatch("列表"));
}

/** 按字段读对象。类型多一个或少一个字段都会编译失败；没给的可选字段不写进结果。 */
export function shape<T extends object>(fields: { [K in keyof T]-?: Reader<T[K]> }): Reader<T> {
  const entries = Object.entries(fields) as [string, Reader<unknown>][];
  return (value) => {
    const source = record(value);
    const result: Record<string, unknown> = {};
    for (const [key, read] of entries) {
      const parsed = read(source[key]);
      if (parsed !== undefined) result[key] = parsed;
    }
    return result as T;
  };
}

/** 桌面主进程和页面一起构建、一起发布，返回值直接按 @workbench/desktop-contract 的类型使用。 */
export function sameBuild<T extends object>(value: unknown): T {
  return record(value) as T;
}
