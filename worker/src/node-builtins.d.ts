// 仓库未安装 @types/node，这里只声明 worker 用到的 Node 内建接口。

declare module "node:crypto" {
  export function timingSafeEqual(a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView): boolean;
}
